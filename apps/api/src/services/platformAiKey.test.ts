// fork: platform AI key saved from Admin -> AI Models.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store: { row: null | { id: string; apiKeyEncrypted: string; keyLast4: string; updatedAt: Date } } = { row: null };

vi.mock('../db', () => {
  const where = () => ({ limit: async () => (store.row ? [store.row] : []) });
  return {
    db: {
      select: () => ({ from: () => ({ where }) }),
      insert: () => ({
        values: (v: { id: string; apiKeyEncrypted: string; keyLast4: string; updatedAt: Date }) => ({
          onConflictDoUpdate: async () => {
            store.row = { id: v.id, apiKeyEncrypted: v.apiKeyEncrypted, keyLast4: v.keyLast4, updatedAt: v.updatedAt };
          },
        }),
      }),
      delete: () => ({ where: async () => { store.row = null; } }),
    },
    getCurrentDbAccessContext: () => ({ scope: 'system' }),
    runOutsideDbContext: <T>(fn: () => T) => fn(),
    withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
  };
});
vi.mock('./clusterInvalidator', () => ({ registerClusterInvalidator: () => ({ name: 'x', invalidateAroundCommit: vi.fn() }) }));

const KEY = 'sk-ant-api03-' + 'a'.repeat(40) + 'WXYZ';

async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
  return import('./platformAiKey');
}

describe('platformAiKey (fork)', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    store.row = null;
    process.env.APP_ENCRYPTION_KEY = 'k'.repeat(64);
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('rejects text that is not an Anthropic key', async () => {
    const m = await load({});
    expect(() => m.normalizePlatformAiKey('hello')).toThrow(/sk-ant-/);
    expect(m.normalizePlatformAiKey(`  ${KEY}  `)).toBe(KEY);
  });

  it('stores the key encrypted, applies it, and reports only the last four characters', async () => {
    const m = await load({});
    const status = await m.storePlatformAiKey(KEY, '11111111-1111-4111-8111-111111111111');
    expect(status).toMatchObject({ source: 'stored', last4: 'WXYZ' });
    expect(store.row?.apiKeyEncrypted).not.toContain(KEY);
    expect(process.env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(JSON.stringify(await m.getPlatformAiKeyStatus())).not.toContain(KEY);
  });

  it('loads a stored key at boot and removes it when cleared', async () => {
    const first = await load({});
    await first.storePlatformAiKey(KEY, '11111111-1111-4111-8111-111111111111');
    const m = await load({}); // a fresh process: env empty, row present
    await m.startPlatformAiKeySync();
    expect(process.env.ANTHROPIC_API_KEY).toBe(KEY);
    await m.clearPlatformAiKey();
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(await m.getPlatformAiKeyStatus()).toEqual({ source: 'none', last4: null, updatedAt: null });
  });

  it('lets the server configuration file win', async () => {
    const m = await load({ ANTHROPIC_API_KEY: 'sk-ant-from-env-file' });
    expect(m.isPlatformAiKeyEnvManaged()).toBe(true);
    expect(await m.getPlatformAiKeyStatus()).toMatchObject({ source: 'env' });
    await expect(m.storePlatformAiKey(KEY, '11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({ status: 409 });
    expect(process.env.ANTHROPIC_API_KEY).toBe('sk-ant-from-env-file');
  });

  it('a bad stored value never throws at boot', async () => {
    store.row = { id: 'global', apiKeyEncrypted: 'not-a-ciphertext', keyLast4: 'WXYZ', updatedAt: new Date() };
    const m = await load({});
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(m.refreshPlatformAiKey()).resolves.toBeUndefined();
    for (const call of err.mock.calls) expect(JSON.stringify(call)).not.toContain('sk-ant');
    err.mockRestore();
  });
});
