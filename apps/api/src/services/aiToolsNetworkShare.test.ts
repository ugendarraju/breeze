import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./aiTools', () => ({ verifyDeviceAccess: vi.fn() }));
vi.mock('./aiToolDbContext', () => ({ inToolDbPhase: vi.fn((_auth: unknown, fn: () => Promise<unknown>) => fn()) }));
vi.mock('./aiDispatch', () => ({ aiExecuteCommand: vi.fn() }));

import { verifyDeviceAccess } from './aiTools';
import { aiExecuteCommand } from './aiDispatch';
import { registerNetworkShareTools } from './aiToolsNetworkShare';
import { CREATE_SHARE_SCRIPT, REMOVE_SHARE_SCRIPT } from './networkShare/networkShareScript';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';

const DEVICE_ID = '33333333-3333-3333-3333-333333333333';

function tools(): Map<string, AiTool> {
  const map = new Map<string, AiTool>();
  registerNetworkShareTools(map);
  return map;
}

function auth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    user: { id: 'user-1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    orgId: 'org-1',
    aiOrigin: { kind: 'ai_assistant', sessionId: 's' },
    ...overrides,
  } as unknown as AuthContext;
}

function device(osType = 'windows') {
  return { device: { id: DEVICE_ID, hostname: 'ASUS-ROG', osType, status: 'online' } } as never;
}

function result(line: Record<string, unknown>, status: 'completed' | 'failed' = 'completed') {
  return { status, exitCode: (line.code as number) ?? 0, stdout: `BREEZE_SHARE_RESULT ${JSON.stringify(line)}\n` };
}

const create = (input: Record<string, unknown>, a = auth()) =>
  tools().get('create_network_share')!.handler({ deviceId: DEVICE_ID, ...input }, a).then((s) => JSON.parse(s));
const remove = (input: Record<string, unknown>, a = auth()) =>
  tools().get('remove_network_share')!.handler({ deviceId: DEVICE_ID, ...input }, a).then((s) => JSON.parse(s));

beforeEach(() => {
  vi.mocked(verifyDeviceAccess).mockReset().mockResolvedValue(device());
  vi.mocked(aiExecuteCommand).mockReset().mockResolvedValue(result({ ok: true, action: 'created', ntfs: 'unchanged', otherShares: [], code: 0 }) as never);
});

describe('registration', () => {
  it('registers both tools at Tier 3, device-scoped and self-managed', () => {
    for (const name of ['create_network_share', 'remove_network_share']) {
      const tool = tools().get(name)!;
      expect(tool.tier).toBe(3);
      expect(tool.deviceArgs).toEqual(['deviceId']);
      expect(tool.selfManagedDbContext).toBe(true);
    }
  });

  it('pre-filing refuses what the handler would refuse, before an approval is filed', () => {
    const check = tools().get('create_network_share')!.validateBeforeFiling!;
    expect(check({ deviceId: DEVICE_ID, path: 'D:\\test', shareName: 'test' }, auth())).toEqual({ ok: true });
    expect(check({ deviceId: DEVICE_ID, path: 'D:\\test', shareName: 'test', permissions: [{ principal: 'Everyone', access: 'full' }] }, auth()))
      .toMatchObject({ ok: false, error: expect.stringMatching(/confirm/) });
    expect(check({ deviceId: DEVICE_ID, path: 'C:\\', shareName: 'test' }, auth())).toMatchObject({ ok: false });
    expect(tools().get('remove_network_share')!.validateBeforeFiling!({ deviceId: DEVICE_ID, shareName: 'ADMIN$' }, auth()))
      .toMatchObject({ ok: false });
  });
});

describe('create_network_share', () => {
  it('dispatches the fixed script as SYSTEM with string parameters and defaults to Everyone read', async () => {
    const out = await create({ path: 'D:\\test', shareName: 'test' });
    expect(aiExecuteCommand).toHaveBeenCalledWith(
      expect.anything(),
      'create_network_share',
      DEVICE_ID,
      'script',
      {
        language: 'powershell',
        runAs: 'system',
        content: CREATE_SHARE_SCRIPT,
        timeoutSeconds: 60,
        parameters: { path: 'D:\\test', sharename: 'test', description: '', permissions: '[{"p":"S-1-1-0","a":"read"}]', ntfs: 'unchanged', broadwrite: 'no' },
      },
      { userId: 'user-1', timeoutMs: 90_000 },
    );
    expect(out).toMatchObject({
      success: true,
      shareName: 'test',
      uncPath: '\\\\ASUS-ROG\\test',
      permissions: 'Everyone: Read',
      defaultedToReadOnly: true,
      ntfs: 'unchanged',
    });
    expect(out.warning).toMatch(/open and copy/);
    expect(out.warning).toMatch(/NTFS permissions still apply/);
  });

  it('passes no requester for a Breeze Assist session, whose user id is the device id', async () => {
    await create({ path: 'D:\\test', shareName: 'test' }, auth({ helperDeviceId: DEVICE_ID, user: { id: DEVICE_ID } as never }));
    expect(vi.mocked(aiExecuteCommand).mock.calls[0]![5]).toEqual({ timeoutMs: 90_000 });
  });

  it('states the risk for an acknowledged Everyone full-control share', async () => {
    vi.mocked(aiExecuteCommand).mockResolvedValue(result({ ok: true, ntfs: 'applied', otherShares: ['old'], code: 0 }) as never);
    const out = await create({
      path: 'D:\\test', shareName: 'test', ntfs: 'match_share', broadWriteAcknowledged: true,
      permissions: [{ principal: 'Everyone', access: 'full' }],
    });
    expect(out).toMatchObject({ success: true, permissions: 'Everyone: Full control', ntfs: 'applied', otherShares: ['old'] });
    expect(out.warning).toMatch(/RISK: anyone .* change or delete/);
    expect(out.warning).toMatch(/also shared under other names/);
    expect(vi.mocked(aiExecuteCommand).mock.calls[0]![4]).toMatchObject({
      parameters: { permissions: '[{"p":"S-1-1-0","a":"full"}]', ntfs: 'match_share', broadwrite: 'approved' },
    });
  });

  it('refuses unacknowledged broad write, system paths and reserved names without contacting the device', async () => {
    for (const input of [
      { path: 'D:\\test', shareName: 'test', permissions: [{ principal: 'Users', access: 'change' }] },
      { path: 'D:\\test', shareName: 'test', permissions: [{ principal: 'BUILTIN\\Users', access: 'full' }] },
      { path: 'C:\\Windows', shareName: 'test' },
      { path: 'D:\\test', shareName: 'IPC$' },
    ]) {
      expect((await create(input)).error).toBeTruthy();
    }
    expect(verifyDeviceAccess).not.toHaveBeenCalled();
    expect(aiExecuteCommand).not.toHaveBeenCalled();
  });

  it('refuses non-Windows devices before dispatch', async () => {
    vi.mocked(verifyDeviceAccess).mockResolvedValue(device('linux'));
    expect((await create({ path: 'D:\\test', shareName: 'test' })).error).toMatch(/only .* Windows/);
    expect(aiExecuteCommand).not.toHaveBeenCalled();
  });

  it('relays a device access refusal', async () => {
    vi.mocked(verifyDeviceAccess).mockResolvedValue({ error: 'Device ASUS-ROG is not online' } as never);
    expect(await create({ path: 'D:\\test', shareName: 'test' })).toEqual({ error: 'Device ASUS-ROG is not online' });
  });

  it('maps device refusals to Breeze messages and keeps OS text in deviceError', async () => {
    vi.mocked(aiExecuteCommand).mockResolvedValue(result({ ok: false, reason: 'share_exists', code: 3 }, 'failed') as never);
    expect(await create({ path: 'D:\\test', shareName: 'test' })).toEqual({
      success: false, reason: 'share_exists', error: expect.stringMatching(/already exists/),
    });

    vi.mocked(aiExecuteCommand).mockResolvedValue(result({ ok: false, reason: 'os_error', detail: 'Access is denied.', code: 6 }, 'failed') as never);
    expect(await create({ path: 'D:\\test', shareName: 'test' })).toEqual({
      success: false, reason: 'os_error', error: 'Windows refused the change.', deviceError: 'Access is denied.',
    });
  });

  it('reports a missing result (timeout, policy refusal) without inventing success', async () => {
    vi.mocked(aiExecuteCommand).mockResolvedValue({ status: 'timeout', error: 'Command timed out' } as never);
    expect(await create({ path: 'D:\\test', shareName: 'test' })).toEqual({
      success: false, error: expect.stringMatching(/did not report a result/), deviceError: 'Command timed out',
    });
  });
});

describe('remove_network_share', () => {
  it('dispatches the fixed remove script with only the share name', async () => {
    vi.mocked(aiExecuteCommand).mockResolvedValue(result({ ok: true, action: 'removed', code: 0 }) as never);
    const out = await remove({ shareName: 'test' });
    expect(vi.mocked(aiExecuteCommand).mock.calls[0]!.slice(1, 5)).toEqual([
      'remove_network_share', DEVICE_ID, 'script',
      { language: 'powershell', runAs: 'system', content: REMOVE_SHARE_SCRIPT, timeoutSeconds: 60, parameters: { sharename: 'test' } },
    ]);
    expect(out).toMatchObject({ success: true, shareName: 'test', uncPath: '\\\\ASUS-ROG\\test' });
  });

  it('refuses admin share names and reports special shares the device refused', async () => {
    expect((await remove({ shareName: 'C$' })).error).toMatch(/reserved|letters/);
    expect(aiExecuteCommand).not.toHaveBeenCalled();
    vi.mocked(aiExecuteCommand).mockResolvedValue(result({ ok: false, reason: 'share_special', code: 5 }, 'failed') as never);
    expect(await remove({ shareName: 'Users' })).toMatchObject({ success: false, reason: 'share_special' });
  });
});
