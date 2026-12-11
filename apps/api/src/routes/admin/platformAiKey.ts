/**
 * fork: platform-admin API for the server-wide Anthropic API key.
 *
 *   GET    /api/v1/admin/platform-ai-key   { source: env|stored|none, last4, updatedAt }
 *   PUT    /api/v1/admin/platform-ai-key   save a key (+ MFA); the key is test-called first
 *   DELETE /api/v1/admin/platform-ai-key   remove the stored key (+ MFA)
 *
 * Mounted under adminRoutes, so platformAdminMiddleware already applies. The
 * key is never returned, logged or put in the audit details.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { requireMfa } from '../../middleware/auth';
import { createAuditLogAsync } from '../../services/auditService';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { ConnectionCheckError, probeAnthropicKey } from '../../services/aiModels/connectionProbe';
import { enqueuePlatformModelSync } from '../../jobs/aiModelDiscoveryWorker';
import {
  clearPlatformAiKey,
  getPlatformAiKeyStatus,
  isPlatformAiKeyEnvManaged,
  normalizePlatformAiKey,
  PlatformAiKeyError,
  storePlatformAiKey,
} from '../../services/platformAiKey';

export const platformAiKeyAdminRoutes = new Hono();

const saveSchema = z.strictObject({ apiKey: z.string().min(1).max(500) });

platformAiKeyAdminRoutes.get('/', async (c) => c.json({ data: await getPlatformAiKeyStatus() }));

platformAiKeyAdminRoutes.put('/', requireMfa(), zValidator('json', saveSchema), async (c) => {
  const auth = c.get('auth');
  if (isPlatformAiKeyEnvManaged()) {
    return c.json({ error: 'This server sets its AI key in its configuration file; change it there.' }, 409);
  }
  let key: string;
  try {
    key = normalizePlatformAiKey(c.req.valid('json').apiKey);
    await probeAnthropicKey(key);
  } catch (error) {
    if (error instanceof PlatformAiKeyError) return c.json({ error: error.message }, error.status);
    if (error instanceof ConnectionCheckError) {
      return c.json({ error: `Anthropic did not accept this key: ${error.message}` }, error.status === 503 ? 503 : 400);
    }
    throw error;
  }

  const status = await storePlatformAiKey(key, auth.user.id);
  await createAuditLogAsync({
    orgId: null,
    actorType: 'user',
    actorId: auth.user.id,
    actorEmail: auth.user.email,
    action: 'platform_ai_key.saved',
    resourceType: 'platform_ai_key',
    resourceId: 'global',
    details: { last4: status.last4 },
    ipAddress: getTrustedClientIpOrUndefined(c),
    userAgent: c.req.header('user-agent'),
    result: 'success',
  });
  // Optional: refresh the model list with the new key. A queue failure must not fail the save.
  void enqueuePlatformModelSync('manual').catch(() => undefined);
  return c.json({ data: status });
});

platformAiKeyAdminRoutes.delete('/', requireMfa(), async (c) => {
  const auth = c.get('auth');
  try {
    const status = await clearPlatformAiKey();
    await createAuditLogAsync({
      orgId: null,
      actorType: 'user',
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'platform_ai_key.cleared',
      resourceType: 'platform_ai_key',
      resourceId: 'global',
      details: {},
      ipAddress: getTrustedClientIpOrUndefined(c),
      userAgent: c.req.header('user-agent'),
      result: 'success',
    });
    return c.json({ data: status });
  } catch (error) {
    if (error instanceof PlatformAiKeyError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});
