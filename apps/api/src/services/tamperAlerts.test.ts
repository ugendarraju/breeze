import { beforeEach, describe, expect, it, vi } from 'vitest';

// Two selects in order: the recent-alert lookup, then the device lookup.
const recentAlerts: Array<{ id: string }> = [];
const deviceRows: Array<{ hostname: string; displayName: string | null }> = [];
const whereArgs: unknown[] = [];
vi.mock('../db', () => ({
  db: {
    select: vi.fn((cols: Record<string, unknown>) => ({
      from: () => ({
        where: (arg: unknown) => {
          whereArgs.push(arg);
          const rows = 'hostname' in cols ? deviceRows : recentAlerts;
          const chain = {
            orderBy: () => chain,
            limit: async () => rows,
          };
          return chain;
        },
      }),
    })),
  },
}));
vi.mock('../db/schema', () => ({
  alerts: { id: 'id', status: 'status', deviceId: 'device_id', configItemName: 'config_item_name', triggeredAt: 'triggered_at' },
  devices: { id: 'id', hostname: 'hostname', displayName: 'display_name' },
}));
vi.mock('./alertService', () => ({ createSourcedAlert: vi.fn(async () => 'new-alert') }));

import { createSourcedAlert } from './alertService';
import { raiseTamperAlert, TAMPER_ALERT_CONFIG_ITEM, tamperAlertMessage, type TamperEvent } from './tamperAlerts';

const DEVICE = { id: 'dev-1', orgId: 'org-1' };
const EVENT: TamperEvent = {
  kind: 'stop_unexpected',
  occurredAt: '2026-12-13T10:00:00Z',
  signedInUser: 'PC-01\\alice',
  detail: 'The Breeze agent service was stopped by something other than Breeze or a system shutdown.',
};

describe('tamper alerts (fork)', () => {
  beforeEach(() => {
    recentAlerts.length = 0;
    deviceRows.length = 0;
    whereArgs.length = 0;
    vi.clearAllMocks();
  });

  it('raises a high alert titled with the hostname', async () => {
    deviceRows.push({ hostname: 'PC-01', displayName: null });
    await expect(raiseTamperAlert(DEVICE, [EVENT])).resolves.toBe('new-alert');
    expect(createSourcedAlert).toHaveBeenCalledTimes(1);
    const params = vi.mocked(createSourcedAlert).mock.calls[0]?.[0];
    expect(params).toMatchObject({
      deviceId: 'dev-1',
      orgId: 'org-1',
      severity: 'high',
      title: 'Breeze agent tampering on PC-01',
      configItemName: TAMPER_ALERT_CONFIG_ITEM,
      context: { source: 'agent_tamper' },
    });
    expect(params?.message).toContain('Signed-in user: PC-01\\alice');
    expect(params?.message).toContain('Agent service stopped at 2026-12-13T10:00:00Z');
  });

  it('prefers the display name', async () => {
    deviceRows.push({ hostname: 'DESKTOP-X1', displayName: 'Reception PC' });
    await raiseTamperAlert(DEVICE, [EVENT]);
    expect(vi.mocked(createSourcedAlert).mock.calls[0]?.[0]?.title).toBe('Breeze agent tampering on Reception PC');
  });

  it('joins a recent open tamper alert instead of raising another', async () => {
    recentAlerts.push({ id: 'open' });
    await expect(raiseTamperAlert(DEVICE, [EVENT])).resolves.toBeNull();
    expect(createSourcedAlert).not.toHaveBeenCalled();
  });

  it('does nothing for an empty batch', async () => {
    await expect(raiseTamperAlert(DEVICE, [])).resolves.toBeNull();
    expect(createSourcedAlert).not.toHaveBeenCalled();
  });

  it('lists every event in the message', () => {
    const msg = tamperAlertMessage('PC-01', [
      EVENT,
      { kind: 'dacl_altered', occurredAt: '2026-12-13T10:01:00Z', detail: 'put back' },
    ]);
    expect(msg.split('\n')).toHaveLength(3);
    expect(msg).toContain('Service permissions changed');
  });
});
