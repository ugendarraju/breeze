import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../services/tamperAlerts', async () => {
  const actual = await vi.importActual<typeof import('../../services/tamperAlerts')>('../../services/tamperAlerts');
  return { ...actual, raiseTamperAlert: vi.fn(async () => 'alert-1') };
});

import { raiseTamperAlert } from '../../services/tamperAlerts';
import { tamperEventsRoutes } from './tamperEvents';

const EVENT = {
  kind: 'process_killed',
  occurredAt: '2026-12-13T10:00:00Z',
  signedInUser: 'PC-01\\alice',
  detail: 'killed',
};

function appWithRole(role: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { deviceId: 'dev-1', agentId: 'agent-1', orgId: 'org-1', siteId: 'site-1', role } as never);
    return next();
  });
  app.route('/agents', tamperEventsRoutes);
  return app;
}

const post = (app: Hono, body: unknown) => app.request('/agents/agent-1/tamper-events', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('agent tamper-events route (fork)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('raises the alert for the authenticated device, not the body', async () => {
    const res = await post(appWithRole('agent'), { events: [EVENT], deviceId: 'someone-else' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, alertId: 'alert-1' });
    expect(raiseTamperAlert).toHaveBeenCalledWith({ id: 'dev-1', orgId: 'org-1' }, [EVENT]);
  });

  it('rejects the watchdog credential', async () => {
    const res = await post(appWithRole('watchdog'), { events: [EVENT] });
    expect(res.status).toBe(403);
    expect(raiseTamperAlert).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown kind', { events: [{ ...EVENT, kind: 'reboot' }] }],
    ['an empty batch', { events: [] }],
    ['more than 20 events', { events: Array.from({ length: 21 }, () => EVENT) }],
    ['a bad timestamp', { events: [{ ...EVENT, occurredAt: 'yesterday' }] }],
  ])('rejects %s', async (_label, body) => {
    const res = await post(appWithRole('agent'), body);
    expect(res.status).toBe(400);
    expect(raiseTamperAlert).not.toHaveBeenCalled();
  });

  it('answers 500 when the alert cannot be written, so the agent keeps the events', async () => {
    vi.mocked(raiseTamperAlert).mockRejectedValueOnce(new Error('db down'));
    const res = await post(appWithRole('agent'), { events: [EVENT] });
    expect(res.status).toBe(500);
  });
});
