import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  afterCommit: [] as Array<() => Promise<void>>,
  selectResults: [] as unknown[][],
  dispatch: vi.fn(),
  deliver: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => {
      const rows = h.selectResults.shift() ?? [];
      const chain: any = { from: () => chain, where: () => chain, limit: () => Promise.resolve(rows) };
      return chain;
    }),
  },
  runAfterDbContextCommit: (_label: string, work: () => Promise<void>) => { h.afterCommit.push(work); },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../db/schema', () => ({
  devices: { id: 'id', orgId: 'orgId', osType: 'osType', status: 'status', agentId: 'agentId', hostname: 'hostname', siteId: 'siteId', customFields: 'customFields' },
  deviceCommands: { id: 'id', deviceId: 'deviceId', type: 'type', payload: 'payload' },
}));
vi.mock('./auditEvents', () => ({ writeAuditEvent: h.audit, requestLikeFromSnapshot: () => ({}) }));
vi.mock('./scriptDispatch', () => ({ dispatchScriptToDevice: h.dispatch }));
vi.mock('./scriptDeferredDelivery', () => ({ deliverDeferredDispatch: h.deliver }));

import {
  GATE_DEADLINE_MS,
  buildGatePayload,
  gateFollowUp,
  parseGateAnswer,
  scheduleGateUpdateDispatch,
} from './softwareUpdateGate';

const GATE_ID = '11111111-2222-4333-8444-555555555555';
const OBS = { packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', folder: 'C:\\Program Files\\obs-studio' };
const DEVICE = { id: 'dev-1', orgId: 'org-1', osType: 'windows', status: 'online', agentId: 'a', hostname: 'ROG', siteId: null, customFields: null };

describe('buildGatePayload', () => {
  it('carries the agent contract fields with the wave-1 defaults, plus server-only folder and issuedAt', () => {
    const now = new Date('2026-12-13T10:00:00.000Z');
    const payload = buildGatePayload([OBS], ['Google Chrome', 'Opera', 'Google Chrome'], now);
    expect(payload).toEqual({
      packages: [{ packageId: OBS.packageId, name: OBS.name, folder: OBS.folder }],
      programs: ['Google Chrome', 'Opera'],
      deadlineAt: '2026-12-13T18:00:00.000Z',
      idleMinutes: 15,
      maxPostpones: 3,
      postponeMinutes: 60,
      askTimeoutMinutes: 10,
      issuedAt: '2026-12-13T10:00:00.000Z',
    });
    expect(GATE_DEADLINE_MS).toBe(8 * 60 * 60_000);
  });
});

describe('parseGateAnswer / gateFollowUp', () => {
  it.each(['close_now', 'idle', 'deadline', 'nobody_signed_in'])('reads go with reason %s', (reason) => {
    expect(parseGateAnswer(`{"gate":"go","reason":"${reason}"}\n`)).toEqual({ gate: 'go', reason });
  });

  it('reads cancelled and ignores extra fields', () => {
    expect(parseGateAnswer('{"gate":"cancelled"}')).toEqual({ gate: 'cancelled' });
    expect(parseGateAnswer('{"gate":"go","reason":"idle","script":"Remove-Item C:\\\\"}')).toEqual({ gate: 'go', reason: 'idle' });
  });

  it.each([
    '',
    'not json',
    '{"gate":"go"}',
    '{"gate":"go","reason":"whenever"}',
    '{"gate":"maybe"}',
    '["go"]',
  ])('rejects %s', (stdout) => {
    expect(parseGateAnswer(stdout)).toBeNull();
  });

  it('force-closes at once for close_now and gracefully for unattended reasons', () => {
    expect(gateFollowUp('completed', '{"gate":"go","reason":"close_now"}', undefined)).toEqual({ mode: 'force', graceful: false, reason: 'close_now' });
    for (const reason of ['idle', 'deadline', 'nobody_signed_in']) {
      expect(gateFollowUp('completed', `{"gate":"go","reason":"${reason}"}`, undefined)).toEqual({ mode: 'force', graceful: true, reason });
    }
  });

  it('falls back to a wait-mode update for an agent that does not know the gate', () => {
    expect(gateFollowUp('failed', undefined, 'unknown command type: software_update_gate')).toEqual({ mode: 'wait', graceful: false, reason: 'agent_unsupported' });
  });

  it('does nothing for cancelled, unreadable, other failures and timeouts', () => {
    expect(gateFollowUp('completed', '{"gate":"cancelled"}', undefined)).toBeNull();
    expect(gateFollowUp('completed', 'garbage', undefined)).toBeNull();
    expect(gateFollowUp('failed', undefined, 'helper crashed')).toBeNull();
    expect(gateFollowUp('timeout', undefined, 'unknown command type: x')).toBeNull();
  });
});

describe('scheduleGateUpdateDispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.afterCommit.length = 0;
    h.selectResults.length = 0;
    h.dispatch.mockResolvedValue({ ok: true, commandId: 'script-1', deliver: vi.fn() });
    h.deliver.mockImplementation(async (d: unknown) => d);
  });

  const run = async (over: Partial<Parameters<typeof scheduleGateUpdateDispatch>[0]> = {}) => {
    scheduleGateUpdateDispatch({
      gateCommandId: GATE_ID,
      deviceId: 'dev-1',
      payload: { packages: [OBS], deadlineAt: '2026-12-13T18:00:00.000Z' },
      requesterId: 'tech-1',
      followUp: { mode: 'force', graceful: true, reason: 'idle' },
      ...over,
    });
    // Nothing runs until the result commits.
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.afterCommit).toHaveLength(1);
    await h.afterCommit[0]!();
  };

  it('dispatches the guarded update from the stored packages as the technician, after commit', async () => {
    h.selectResults.push([DEVICE], [], []);
    await run();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const input = h.dispatch.mock.calls[0]![0];
    expect(input).toMatchObject({
      device: DEVICE,
      runAs: 'system',
      triggeredBy: 'tech-1',
      createdBy: 'tech-1',
      deferDelivery: true,
      hangWatch: true,
      offlinePolicy: { kind: 'queue', deliverWithinMs: 60 * 60_000 },
      source: { kind: 'raw', language: 'powershell', provenance: 'software_update_guarded' },
    });
    expect(input.source.content).toContain('mode: force, graceful close');
    expect(input.source.content).toContain(`# BREEZE_GATE ${GATE_ID}`);
    expect(input.source.content).toContain("Id = 'OBSProject.OBSStudio'");
    expect(h.deliver).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'device.software.update_gate.dispatch', actorId: 'tech-1', orgId: 'org-1', result: 'success',
    }));
  });

  it('dispatches a plain wait-mode update for an old agent', async () => {
    h.selectResults.push([DEVICE], [], []);
    await run({ followUp: { mode: 'wait', graceful: false, reason: 'agent_unsupported' } });
    const content = h.dispatch.mock.calls[0]![0].source.content as string;
    expect(content).toContain('mode: wait');
    expect(content).not.toContain('Stop-Process');
  });

  it('skips a gate the technician cancelled, or one that already dispatched', async () => {
    h.selectResults.push([DEVICE], [{ id: 'cancel-1' }]);
    await run();
    expect(h.dispatch).not.toHaveBeenCalled();

    h.afterCommit.length = 0;
    h.selectResults.push([DEVICE], [], [{ id: 'script-0' }]);
    await run();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('never dispatches without a requester, packages, a usable device, or with an unsafe stored folder', async () => {
    await run({ requesterId: null });
    h.afterCommit.length = 0;
    await run({ payload: { packages: [] } });
    h.afterCommit.length = 0;
    h.selectResults.push([{ ...DEVICE, status: 'decommissioned' }]);
    await run();
    h.afterCommit.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await run({ payload: { packages: [{ ...OBS, folder: 'C:\\Windows' }] } });
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});
