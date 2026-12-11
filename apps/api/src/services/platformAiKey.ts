/**
 * fork: the platform (server-wide) Anthropic API key, set by a platform admin
 * from Admin -> AI Models instead of ANTHROPIC_API_KEY in the server's .env.
 *
 * Every platform-key reader (candidateLoader, llmConfigResolver, discovery,
 * sdkChildEnv, ...) reads `process.env.ANTHROPIC_API_KEY` at call time, so the
 * stored key is applied by setting that variable in each process. This keeps
 * the change in one fork file instead of a getter at every upstream call site.
 *
 * Rules:
 * - The server's own env wins. If any platform credential was set when this
 *   process started, the stored key is never applied and cannot be saved.
 * - The key is encrypted at rest (secretCrypto, column-bound AAD) and is never
 *   returned, logged or audited; only its last four characters are kept.
 * - Each process loads the row at boot, again every minute, and right after
 *   another process announces a change on the cluster cache bus.
 */
import { eq } from 'drizzle-orm';
import { getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext, db } from '../db';
import { platformAiKey } from '../db/schema/platformAiKey';
import { registerClusterInvalidator } from './clusterInvalidator';
import { columnAad, encryptedColumnRegistry, type EncryptedColumnSpec } from './encryptedColumnRegistry';
import { decryptSecret, encryptSecret } from './secretCrypto';

const ROW_ID = 'global';
const REFRESH_INTERVAL_MS = 60_000;

/** Env names that already give this server a platform credential (llm/llmAvailability.ts). */
const PLATFORM_CREDENTIAL_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;

/** Captured once at module load, before this module ever writes process.env. */
const envManagedAtBoot = PLATFORM_CREDENTIAL_ENV.some((name) => (process.env[name] ?? '').trim() !== '');

const KEY_SPEC: EncryptedColumnSpec = (() => {
  const spec = encryptedColumnRegistry.find((e) => e.table === 'platform_ai_key' && e.column === 'api_key_encrypted');
  if (!spec) throw new Error('platform_ai_key.api_key_encrypted is missing from encryptedColumnRegistry');
  return spec;
})();

export class PlatformAiKeyError extends Error {
  constructor(message: string, readonly status: 400 | 409) {
    super(message);
    this.name = 'PlatformAiKeyError';
  }
}

export type PlatformAiKeySource = 'env' | 'stored' | 'none';
export interface PlatformAiKeyStatus {
  source: PlatformAiKeySource;
  last4: string | null;
  updatedAt: string | null;
}

export function isPlatformAiKeyEnvManaged(): boolean {
  return envManagedAtBoot;
}

function applyKey(key: string | null): void {
  if (envManagedAtBoot) return;
  if (key) process.env.ANTHROPIC_API_KEY = key;
  else delete process.env.ANTHROPIC_API_KEY;
}

async function inSystemScope<T>(fn: () => Promise<T>): Promise<T> {
  return getCurrentDbAccessContext()?.scope === 'system'
    ? fn()
    : runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

async function readRow() {
  const rows = await inSystemScope(() => db.select().from(platformAiKey).where(eq(platformAiKey.id, ROW_ID)).limit(1));
  return rows[0];
}

export function sealPlatformAiKey(apiKey: string): string {
  const sealed = encryptSecret(apiKey, { aad: columnAad(KEY_SPEC) });
  if (!sealed) throw new PlatformAiKeyError('Could not encrypt the key.', 400);
  return sealed;
}

export function openPlatformAiKey(sealed: string): string | null {
  return decryptSecret(sealed, { aad: columnAad(KEY_SPEC) }) || null;
}

/** Reads the stored key and applies it to this process. Never throws; never logs the key. */
export async function refreshPlatformAiKey(): Promise<void> {
  if (envManagedAtBoot) return;
  try {
    const row = await readRow();
    applyKey(row ? openPlatformAiKey(row.apiKeyEncrypted) : null);
  } catch (error) {
    console.error('[platformAiKey] could not load the stored platform AI key:', error instanceof Error ? error.name : 'unknown error');
  }
}

const invalidator = registerClusterInvalidator('platform-ai-key', () => {
  // No I/O here (bus contract): schedule the reload instead.
  setTimeout(() => void refreshPlatformAiKey(), 0).unref?.();
});

let refreshTimer: ReturnType<typeof setInterval> | null = null;

/** Boot: load before workers start, then keep every process in step. */
export async function startPlatformAiKeySync(): Promise<void> {
  if (envManagedAtBoot) return;
  await refreshPlatformAiKey();
  if (!refreshTimer) {
    refreshTimer = setInterval(() => void refreshPlatformAiKey(), REFRESH_INTERVAL_MS);
    refreshTimer.unref?.();
  }
}

export async function getPlatformAiKeyStatus(): Promise<PlatformAiKeyStatus> {
  if (envManagedAtBoot) return { source: 'env', last4: null, updatedAt: null };
  const row = await readRow();
  if (!row) return { source: 'none', last4: null, updatedAt: null };
  return { source: 'stored', last4: row.keyLast4, updatedAt: row.updatedAt.toISOString() };
}

export function normalizePlatformAiKey(raw: string): string {
  const key = raw.trim();
  if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key)) {
    throw new PlatformAiKeyError('That does not look like an Anthropic API key (it should start with sk-ant-).', 400);
  }
  return key;
}

/** Stores an already-validated key and applies it here; other processes follow via the bus. */
export async function storePlatformAiKey(key: string, userId: string): Promise<PlatformAiKeyStatus> {
  if (envManagedAtBoot) {
    throw new PlatformAiKeyError('This server sets its AI key in its configuration file; change it there.', 409);
  }
  const values = { apiKeyEncrypted: sealPlatformAiKey(key), keyLast4: key.slice(-4), updatedBy: userId, updatedAt: new Date() };
  await inSystemScope(async () => {
    await db.insert(platformAiKey).values({ id: ROW_ID, ...values }).onConflictDoUpdate({ target: platformAiKey.id, set: values });
    invalidator.invalidateAroundCommit();
  });
  applyKey(key);
  return { source: 'stored', last4: values.keyLast4, updatedAt: values.updatedAt.toISOString() };
}

export async function clearPlatformAiKey(): Promise<PlatformAiKeyStatus> {
  if (envManagedAtBoot) {
    throw new PlatformAiKeyError('This server sets its AI key in its configuration file; change it there.', 409);
  }
  await inSystemScope(async () => {
    await db.delete(platformAiKey).where(eq(platformAiKey.id, ROW_ID));
    invalidator.invalidateAroundCommit();
  });
  applyKey(null);
  return { source: 'none', last4: null, updatedAt: null };
}
