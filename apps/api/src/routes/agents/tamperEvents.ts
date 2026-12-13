// fork: tamper protection v1. The main agent reports stops, kills and lock
// changes Breeze did not make; each batch raises (or joins a recent) normal
// Breeze alert on the device. The device and org come from the authenticated
// agent context, never from the body.
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { withDbTransaction } from '../../db';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import { raiseTamperAlert, TAMPER_EVENT_KINDS } from '../../services/tamperAlerts';

const MAX_BODY_BYTES = 32 * 1024;

export const tamperEventsBodySchema = z.object({
  events: z.array(z.object({
    kind: z.enum(TAMPER_EVENT_KINDS),
    occurredAt: z.string().datetime({ offset: true }),
    signedInUser: z.string().max(256).optional(),
    detail: z.string().max(1000),
  })).min(1).max(20),
});

export const tamperEventsRoutes = new Hono();
// Tamper reports are the main agent's job; reject watchdog tokens.
tamperEventsRoutes.use('*', requireAgentRole);

tamperEventsRoutes.post(
  '/:id/tamper-events',
  async (c, next) => {
    const len = Number.parseInt(c.req.header('content-length') ?? '', 10);
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) return c.json({ error: 'Body too large' }, 413);
    return next();
  },
  zValidator('json', tamperEventsBodySchema),
  async (c) => {
    const { events } = c.req.valid('json');
    const agent = c.get('agent') as { deviceId?: string; orgId?: string } | undefined;
    if (!agent?.deviceId || !agent.orgId) {
      return c.json({ error: 'Agent context missing device or organization' }, 401);
    }
    const device = { id: agent.deviceId, orgId: agent.orgId };

    // Savepoint with the catch outside it, so an alert failure answers 500
    // here (the agent keeps the events and retries) instead of poisoning the
    // request transaction (docs/agents/tenancy-rls.md).
    let alertId: string | null;
    try {
      alertId = await withDbTransaction(() => raiseTamperAlert(device, events));
    } catch (err) {
      console.error('[tamper-events] alert creation failed:', err instanceof Error ? err.message : err);
      return c.json({ error: 'Failed to record tamper events' }, 500);
    }
    console.warn(`[tamper-events] device ${device.id}: ${events.map((e) => e.kind).join(', ')}${alertId ? ` -> alert ${alertId}` : ' (joined a recent alert)'}`);
    return c.json({ ok: true, alertId });
  },
);
