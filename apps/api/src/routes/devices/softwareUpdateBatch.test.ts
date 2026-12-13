import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  select: vi.fn(),
  getDevice: vi.fn(),
  queue: vi.fn(),
  waitForResult: vi.fn(),
  resolve: vi.fn(),
  dispatch: vi.fn(),
  audit: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: { select: h.select },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  withDbTransaction: (fn: () => unknown) => fn(),
}));

vi.mock('../../db/schema', () => ({
  softwareInventory: { deviceId: 'deviceId', name: 'name', installLocation: 'installLocation', uninstallString: 'uninstallString' },
  deviceCommands: { id: 'id', deviceId: 'deviceId', type: 'type', status: 'status', createdAt: 'createdAt', completedAt: 'completedAt', result: 'result', payload: 'payload' },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', { user: { id: 'user-123' }, scope: 'organization', orgId: 'org-123', token: { mfa: true } });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    const permissions = [{ resource: 'devices', action: 'execute' }, { resource: 'devices', action: 'read' }];
    if (c.req.header('x-no-scripts') !== 'true') permissions.push({ resource: 'scripts', action: 'execute' });
    c.set('permissions', { permissions, partnerId: null, orgId: 'org-123', roleId: 'role', scope: 'organization' });
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  getDeviceWithOrgCheck: h.getDevice,
}));

vi.mock('../../services/commandQueue', () => ({
  CommandTypes: {
    SOFTWARE_UPDATE: 'software_update',
    NOTIFY_USER: 'notify_user',
    SOFTWARE_UPDATE_GATE: 'software_update_gate',
    SOFTWARE_UPDATE_GATE_CANCEL: 'software_update_gate_cancel',
  },
  queueCommandForExecution: h.queue,
  waitForCommandResult: h.waitForResult,
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: h.audit }));
vi.mock('../../services/commandCancelPropagation', () => ({ cancelDeviceCommands: h.cancel }));

vi.mock('../../services/softwareUpdateTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/softwareUpdateTarget')>()),
  resolveWindowsUpdatePackageId: h.resolve,
}));

vi.mock('../../services/scriptDispatch', () => ({ dispatchScriptToDevice: h.dispatch }));
vi.mock('../../services/scriptDeferredDelivery', () => ({ deliverDeferredDispatch: vi.fn(async (d: unknown) => d) }));

import { softwareUpdateBatchRoutes } from './softwareUpdateBatch';

const DEVICE = { id: 'device-1', orgId: 'org-123', siteId: null, hostname: 'ROG', status: 'online', osType: 'windows' };
const IDS: Record<string, string> = { 'OBS Studio': 'OBSProject.OBSStudio', Zoom: 'Zoom.Zoom' };
const FOLDERS: Record<string, unknown[]> = {
  'OBS Studio': [{ installLocation: null, uninstallString: '"C:\\Program Files\\obs-studio\\uninstall.exe"' }],
  Zoom: [{ installLocation: 'C:\\Program Files\\Zoom', uninstallString: null }],
};

/** db.select(...).from(...).where(...).limit(n) resolving to rows chosen per call. */
function inventory(rowsFor: (call: number) => unknown[]) {
  let call = 0;
  h.select.mockImplementation(() => {
    const rows = rowsFor(call++);
    const chain: any = { from: () => chain, where: () => chain, orderBy: () => chain, limit: () => Promise.resolve(rows) };
    return chain;
  });
}

const detectOutput = (programs: Record<string, string[]>) => ({
  status: 'completed',
  result: {
    stdout: Object.entries(programs)
      .map(([id, list]) => `BREEZE_SOFTWARE_UPDATE ${JSON.stringify({ phase: 'detect', packageId: id, programs: list })}`)
      .join('\r\n'),
  },
});

let app: Hono;
const post = (body: unknown, headers: Record<string, string> = {}) =>
  app.request('/devices/device-1/software/update-batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  app = new Hono();
  app.route('/devices', softwareUpdateBatchRoutes);
  h.getDevice.mockResolvedValue(DEVICE);
  h.resolve.mockImplementation(async (_d: string, name: string) => (IDS[name] ? { packageId: IDS[name], via: 'detected_update' } : null));
  const names = ['OBS Studio', 'Zoom'];
  inventory((call) => FOLDERS[names[call] ?? ''] ?? []);
  let n = 0;
  h.dispatch.mockImplementation(async () => ({ ok: true, commandId: `cmd-${++n}`, executionId: null }));
  h.queue.mockResolvedValue({ command: { id: 'notify-1' } });
});

describe('POST /devices/:id/software/update-batch', () => {
  it('detects blockers, sends ONE combined notice, then ONE update script for the batch', async () => {
    h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': ['Google Chrome', 'Opera'], 'Zoom.Zoom': ['Google Chrome'] }));

    const res = await post({ items: [{ name: 'OBS Studio' }, { name: 'Zoom' }] });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      delivery: 'script',
      commandId: 'cmd-2',
      detection: 'done',
      notified: true,
      packages: [
        { name: 'OBS Studio', packageId: 'OBSProject.OBSStudio', programs: ['Google Chrome', 'Opera'] },
        { name: 'Zoom', packageId: 'Zoom.Zoom', programs: ['Google Chrome'] },
      ],
    });

    // detect, then update — both SYSTEM scripts owned by the requester
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    const [detect, update] = h.dispatch.mock.calls.map((c) => c[0]);
    expect(detect.source.provenance).toBe('software_update_detect');
    expect(detect.source.content).not.toContain('Stop-Process');
    expect(update.source.provenance).toBe('software_update_guarded');
    expect(update.source.content).toContain("Dir = 'C:\\Program Files\\obs-studio'");
    expect(update.source.content).toContain("Dir = 'C:\\Program Files\\Zoom'");
    expect(update.source.content).not.toContain('Stop-Process');
    expect(update).toMatchObject({ runAs: 'system', createdBy: 'user-123', offlinePolicy: { kind: 'reject' } });
    // fork: only the update run is watched for an installer stuck on a hidden dialog
    expect(update.hangWatch).toBe(true);
    expect(detect).not.toHaveProperty('hangWatch');

    // one notification naming every blocking program once
    const notices = h.queue.mock.calls.filter((c) => c[1] === 'notify_user');
    expect(notices).toHaveLength(1);
    expect(notices[0]![2].body).toContain('close Google Chrome, Opera so OBS Studio, Zoom can update');
    expect(h.queue.mock.calls.some((c) => c[1] === 'software_update')).toBe(false);
  });

  it('just announces the updates when nothing blocks them', async () => {
    h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': [] }));
    const res = await post({ items: [{ name: 'OBS Studio' }] });
    expect(res.status).toBe(200);
    expect(h.queue.mock.calls[0]![2]).toMatchObject({ body: 'Your IT team is updating OBS Studio.', urgency: 'normal' });
  });

  it('force mode ships the stop-and-update script', async () => {
    h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': ['Google Chrome'] }));
    await post({ items: [{ name: 'OBS Studio' }], mode: 'force' });
    expect(h.dispatch.mock.calls[1]![0].source.content).toContain('Stop-Process');
    expect(h.queue.mock.calls[0]![2].body).toContain('These programs will be closed');
  });

  it('skips packages it cannot pin to an exact id, and refuses when none are left', async () => {
    h.waitForResult.mockResolvedValue(detectOutput({}));
    const mixed = await (await post({ items: [{ name: 'OBS Studio' }, { name: 'Mystery App' }] })).json();
    expect(mixed.skipped).toEqual([{ name: 'Mystery App', reason: 'package_unresolved' }]);

    h.dispatch.mockClear();
    h.resolve.mockResolvedValue(null);
    const res = await post({ items: [{ name: 'Mystery App' }] });
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe('PACKAGE_UNRESOLVED');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('falls back to queued software_update per package when the device is offline', async () => {
    h.dispatch.mockResolvedValue({ ok: false, code: 'device_offline', error: 'Device is offline' });
    h.queue.mockImplementation(async () => ({ command: { id: `q-${h.queue.mock.calls.length}` } }));

    const body = await (await post({ items: [{ name: 'OBS Studio' }, { name: 'Zoom' }] })).json();

    expect(body).toMatchObject({ delivery: 'queued', reason: 'offline', notified: false });
    const updates = h.queue.mock.calls.filter((c) => c[1] === 'software_update');
    expect(updates.map((c) => c[2])).toEqual([
      { name: 'OBSProject.OBSStudio', packageId: 'OBSProject.OBSStudio', displayName: 'OBS Studio', source: 'device_software_tab' },
      { name: 'Zoom.Zoom', packageId: 'Zoom.Zoom', displayName: 'Zoom', source: 'device_software_tab' },
    ]);
  });

  it('falls back to queued software_update without scripts.execute; Close & update needs it', async () => {
    const plain = await (await post({ items: [{ name: 'OBS Studio' }] }, { 'x-no-scripts': 'true' })).json();
    expect(plain).toMatchObject({ delivery: 'queued', reason: 'no_script_permission' });
    expect(h.dispatch).not.toHaveBeenCalled();

    const force = await post({ items: [{ name: 'OBS Studio' }], mode: 'force' }, { 'x-no-scripts': 'true' });
    expect(force.status).toBe(403);
  });

  it('still updates when detection times out', async () => {
    h.waitForResult.mockResolvedValue({ status: 'timeout', result: null });
    const body = await (await post({ items: [{ name: 'OBS Studio' }] })).json();
    expect(body).toMatchObject({ delivery: 'script', detection: 'timeout' });
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  // fork: Ask user & update.
  describe("mode 'ask'", () => {
    it('queues ONE gate for the batch as the technician, with no notice and no update script', async () => {
      h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': ['Google Chrome', 'Opera'], 'Zoom.Zoom': ['Google Chrome'] }));
      h.queue.mockResolvedValue({ command: { id: 'gate-1' } });
      const before = Date.now();

      const res = await post({ items: [{ name: 'OBS Studio' }, { name: 'Zoom' }], mode: 'ask' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ success: true, delivery: 'ask', commandId: 'gate-1', detection: 'done', notified: false });
      // Only the detect script ran; the update waits for the user's answer.
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(h.queue).toHaveBeenCalledTimes(1);
      const [deviceId, type, payload, options] = h.queue.mock.calls[0]!;
      expect(deviceId).toBe('device-1');
      expect(type).toBe('software_update_gate');
      expect(payload).toMatchObject({
        packages: [
          { packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', folder: 'C:\\Program Files\\obs-studio' },
          { packageId: 'Zoom.Zoom', name: 'Zoom', folder: 'C:\\Program Files\\Zoom' },
        ],
        programs: ['Google Chrome', 'Opera'],
        idleMinutes: 15,
        maxPostpones: 3,
        postponeMinutes: 60,
        askTimeoutMinutes: 10,
      });
      const deadline = Date.parse(payload.deadlineAt);
      expect(deadline - before).toBeGreaterThanOrEqual(8 * 60 * 60_000 - 1000);
      expect(deadline - Date.now()).toBeLessThanOrEqual(8 * 60 * 60_000);
      expect(body.deadlineAt).toBe(payload.deadlineAt);
      expect(options).toMatchObject({ userId: 'user-123', expectedOrgId: 'org-123', offlinePolicy: { kind: 'queue', deliverWithinMs: 8 * 60 * 60_000 } });
      expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'device.software.update_batch.queue',
        details: expect.objectContaining({ mode: 'ask', delivery: 'ask', commandId: 'gate-1' }),
      }));
    });

    it('behaves exactly like wait mode when nothing blocks the updates', async () => {
      h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': [] }));
      const body = await (await post({ items: [{ name: 'OBS Studio' }], mode: 'ask' })).json();
      expect(body).toMatchObject({ delivery: 'script', commandId: 'cmd-2', notified: true });
      expect(h.dispatch.mock.calls[1]![0].source.content).toContain('mode: wait');
      expect(h.queue.mock.calls.map((c) => c[1])).toEqual(['notify_user']);
    });

    it('updates the usual way when detection times out', async () => {
      h.waitForResult.mockResolvedValue({ status: 'timeout', result: null });
      const body = await (await post({ items: [{ name: 'OBS Studio' }], mode: 'ask' })).json();
      expect(body).toMatchObject({ delivery: 'script', detection: 'timeout' });
      expect(h.queue.mock.calls.some((c) => c[1] === 'software_update_gate')).toBe(false);
    });

    it('falls back to queued software_update when the device is offline', async () => {
      h.dispatch.mockResolvedValue({ ok: false, code: 'device_offline', error: 'Device is offline' });
      const body = await (await post({ items: [{ name: 'OBS Studio' }], mode: 'ask' })).json();
      expect(body).toMatchObject({ delivery: 'queued', reason: 'offline' });
      expect(h.queue.mock.calls.map((c) => c[1])).toEqual(['software_update']);
    });

    it('needs scripts.execute, since the update it triggers is a SYSTEM script', async () => {
      const res = await post({ items: [{ name: 'OBS Studio' }], mode: 'ask' }, { 'x-no-scripts': 'true' });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('SCRIPTS_PERMISSION_REQUIRED');
      expect(h.queue).not.toHaveBeenCalled();
    });

    it('a new Ask replaces every waiting prompt (the agent holds one per device) and carries their packages over', async () => {
      const OLD = '11111111-2222-4333-8444-555555555555';
      const OTHER = '22222222-2222-4333-8444-555555555555';
      // Calls: inventory (OBS), the open-gate lookup, then the existing-cancel lookup for OTHER.
      inventory((call) => (call === 0
        ? FOLDERS['OBS Studio']!
        : call === 1
          ? [
              { id: OLD, status: 'pending', payload: { packages: [{ packageId: 'obsproject.obsstudio', name: 'OBS Studio' }], programs: ['Stale'] } },
              { id: OTHER, status: 'sent', payload: { packages: [{ packageId: 'Zoom.Zoom', name: 'Zoom', folder: 'C:\\Program Files\\Zoom' }], programs: ['Zoom Meetings'] } },
            ]
          : []));
      h.cancel.mockResolvedValue([{ id: OLD }]);
      h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': ['Google Chrome'] }));
      h.queue.mockImplementation(async (_d: string, type: string) => ({ command: { id: type === 'software_update_gate_cancel' ? 'cancel-1' : 'gate-2' } }));

      const body = await (await post({ items: [{ name: 'OBS Studio' }], mode: 'ask' })).json();

      expect(body).toMatchObject({ delivery: 'ask', commandId: 'gate-2' });
      expect(h.cancel).toHaveBeenCalledTimes(1);
      expect(h.queue.mock.calls.map((c) => c[1])).toEqual(['software_update_gate_cancel', 'software_update_gate']);
      expect(h.queue.mock.calls[0]![2]).toEqual({ gateCommandId: OTHER });
      expect(h.queue.mock.calls[1]![2]).toMatchObject({
        packages: [
          { packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', folder: 'C:\\Program Files\\obs-studio' },
          { packageId: 'Zoom.Zoom', name: 'Zoom', folder: 'C:\\Program Files\\Zoom' },
        ],
        programs: ['Google Chrome', 'Zoom Meetings'],
      });
      expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: expect.objectContaining({ withdrawnGates: [OLD, OTHER] }),
      }));
    });

    it('an Ask that needs no prompt leaves a waiting prompt for other packages alone', async () => {
      const OTHER = '22222222-2222-4333-8444-555555555555';
      inventory((call) => (call === 0
        ? FOLDERS['OBS Studio']!
        : call === 1
          ? [{ id: OTHER, status: 'sent', payload: { packages: [{ packageId: 'Zoom.Zoom', name: 'Zoom' }] } }]
          : []));
      h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': [] }));

      const body = await (await post({ items: [{ name: 'OBS Studio' }], mode: 'ask' })).json();

      expect(body).toMatchObject({ delivery: 'script' });
      expect(h.cancel).not.toHaveBeenCalled();
      expect(h.queue.mock.calls.map((c) => c[1])).toEqual(['notify_user']);
    });

    it('reports a gate that could not be queued', async () => {
      h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': ['Google Chrome'] }));
      h.queue.mockResolvedValue({ error: 'trust denied' });
      const res = await post({ items: [{ name: 'OBS Studio' }], mode: 'ask' });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('GATE_NOT_QUEUED');
    });
  });

  it('is Windows-only', async () => {
    h.getDevice.mockResolvedValue({ ...DEVICE, osType: 'macos' });
    expect((await post({ items: [{ name: 'Firefox' }] })).status).toBe(422);
  });
});

describe('Close & update with a prompt waiting', () => {
  it('asks the agent to cancel the delivered prompt before force-updating, so it cannot fire again later', async () => {
    const GATE = '33333333-2222-4333-8444-555555555555';
    inventory((call) => (call === 0
      ? FOLDERS['OBS Studio']!
      : call === 1
        ? [{ id: GATE, status: 'sent', payload: { packages: [{ packageId: 'OBSProject.OBSStudio', name: 'OBS Studio' }] } }]
        : []));
    h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': ['Google Chrome'] }));
    h.queue.mockImplementation(async (_d: string, type: string) => ({ command: { id: type === 'software_update_gate_cancel' ? 'cancel-9' : 'notify-1' } }));

    const body = await (await post({ items: [{ name: 'OBS Studio' }], mode: 'force' })).json();

    expect(body).toMatchObject({ delivery: 'script' });
    expect(h.queue.mock.calls[0]!.slice(0, 3)).toEqual(['device-1', 'software_update_gate_cancel', { gateCommandId: GATE }]);
    expect(h.dispatch.mock.calls[1]![0].source.content).toContain('mode: force');
  });

  it('plain Update leaves a waiting prompt alone', async () => {
    h.waitForResult.mockResolvedValue(detectOutput({ 'OBSProject.OBSStudio': [] }));
    await post({ items: [{ name: 'OBS Studio' }] });
    expect(h.queue.mock.calls.map((c) => c[1])).toEqual(['notify_user']);
    // Only the inventory lookup: no open-gate query in wait mode.
    expect(h.select).toHaveBeenCalledTimes(1);
  });
});

describe('GET /devices/:id/software/update-status', () => {
  it('returns the latest state per package from recent update commands', async () => {
    inventory(() => [
      {
        id: 'cmd-2', type: 'software_update', status: 'failed',
        createdAt: '2026-11-15T05:32:55Z', completedAt: '2026-11-15T05:33:02Z',
        payload: { name: 'OBSProject.OBSStudio', packageId: 'OBSProject.OBSStudio', displayName: 'OBS Studio' },
        result: { error: 'Files modified by the installer are currently in use by a different application.\nInstaller failed with exit code: 6' },
      },
      {
        id: 'cmd-1', type: 'software_update', status: 'completed',
        createdAt: '2026-11-15T05:02:18Z', completedAt: '2026-11-15T05:02:35Z',
        payload: { packageId: 'CodecGuide.K-LiteCodecPack.Standard', displayName: 'K-Lite Codec Pack 20.1.0 Standard' },
        result: { status: 'completed', exitCode: 0 },
      },
    ]);
    const res = await app.request('/devices/device-1/software/update-status');
    expect(res.status).toBe(200);
    const { packages } = await res.json();
    expect(packages).toEqual([
      expect.objectContaining({
        packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', state: 'failed',
        message: 'Files are in use by another program, installer exit code 6', commandId: 'cmd-2',
      }),
      expect.objectContaining({ packageId: 'CodecGuide.K-LiteCodecPack.Standard', state: 'succeeded', message: null }),
    ]);
  });

  it('returns an empty list when nothing was updated recently', async () => {
    inventory(() => []);
    expect(await (await app.request('/devices/device-1/software/update-status')).json()).toEqual({ packages: [] });
  });
});

describe('POST /devices/:id/software/update-gate/:commandId/cancel', () => {
  const GATE = '11111111-2222-4333-8444-555555555555';
  const cancel = (id = GATE) => app.request(`/devices/device-1/software/update-gate/${id}/cancel`, { method: 'POST' });

  it('cancels an undelivered gate in place, so it is never delivered', async () => {
    inventory(() => [{ id: GATE, status: 'pending' }]);
    h.cancel.mockResolvedValue([{ id: GATE }]);
    const res = await cancel();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, delivery: 'cancelled_in_place' });
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(h.queue).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'device.software.update_gate.cancel' }));
  });

  it('queues a cancel for a delivered gate, once', async () => {
    inventory((call) => (call === 0 ? [{ id: GATE, status: 'sent' }] : []));
    h.queue.mockResolvedValue({ command: { id: 'cancel-1' } });
    const res = await cancel();
    expect(await res.json()).toEqual({ success: true, delivery: 'queued', commandId: 'cancel-1' });
    expect(h.queue).toHaveBeenCalledWith('device-1', 'software_update_gate_cancel', { gateCommandId: GATE }, expect.objectContaining({
      userId: 'user-123', offlinePolicy: { kind: 'queue', deliverWithinMs: 8 * 60 * 60_000 },
    }));

    h.queue.mockClear();
    inventory((call) => (call === 0 ? [{ id: GATE, status: 'sent' }] : [{ id: 'cancel-1' }]));
    expect(await (await cancel()).json()).toEqual({ success: true, delivery: 'queued', commandId: 'cancel-1' });
    expect(h.queue).not.toHaveBeenCalled();
  });

  it('sends the agent the lowercase gate id even when the URL has it in uppercase', async () => {
    const LETTERS = 'abcdef12-2222-4333-8444-abcdefabcdef';
    inventory((call) => (call === 0 ? [{ id: LETTERS, status: 'sent' }] : []));
    h.queue.mockResolvedValue({ command: { id: 'cancel-1' } });
    await cancel(LETTERS.toUpperCase());
    expect(h.queue).toHaveBeenCalledWith('device-1', 'software_update_gate_cancel', { gateCommandId: LETTERS }, expect.anything());
  });

  it('asks the agent to cancel when the gate was claimed between the read and the cancel', async () => {
    inventory((call) => (call === 0 ? [{ id: GATE, status: 'pending' }] : []));
    h.cancel.mockResolvedValue([]);
    h.queue.mockResolvedValue({ command: { id: 'cancel-2' } });
    expect(await (await cancel()).json()).toMatchObject({ delivery: 'queued', commandId: 'cancel-2' });
  });

  it('refuses a finished, unknown or malformed gate', async () => {
    inventory(() => [{ id: GATE, status: 'completed' }]);
    expect((await cancel()).status).toBe(409);
    inventory(() => []);
    expect((await cancel()).status).toBe(404);
    expect((await cancel('not-a-uuid')).status).toBe(400);
    expect(h.queue).not.toHaveBeenCalled();
  });
});
