// fork: tamper protection v1. Turns the agent's tamper reports into a normal
// Breeze alert on the device through createSourcedAlert (the rule-less alert
// path battery health and warranty use), so notifications, escalation and
// automations see it. No new table.
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import { db } from '../db';
import { alerts, devices } from '../db/schema';
import { createSourcedAlert } from './alertService';

export const TAMPER_ALERT_CONFIG_ITEM = 'agent_tamper';
/** An open tamper alert younger than this absorbs new reports (no alert storm). */
export const TAMPER_ALERT_DEDUPE_MS = 10 * 60 * 1000;

export const TAMPER_EVENT_KINDS = [
  'stop_unexpected',
  'windows_installer_stop',
  'process_killed',
  'watchdog_stopped',
  'dacl_altered',
  'uninstall_entry_altered',
  'start_type_altered',
] as const;
export type TamperEventKind = (typeof TAMPER_EVENT_KINDS)[number];

export type TamperEvent = {
  kind: TamperEventKind;
  occurredAt: string;
  signedInUser?: string;
  detail: string;
};

const KIND_LABELS: Record<TamperEventKind, string> = {
  stop_unexpected: 'Agent service stopped',
  windows_installer_stop: 'Agent stopped by Windows Installer',
  process_killed: 'Agent process killed',
  watchdog_stopped: 'Watchdog service stopped',
  dacl_altered: 'Service permissions changed',
  uninstall_entry_altered: 'Uninstall entry changed',
  start_type_altered: 'Service start type changed',
};

export function tamperAlertMessage(hostname: string, events: readonly TamperEvent[]): string {
  const lines = events.map((e) => {
    const who = e.signedInUser ? ` Signed-in user: ${e.signedInUser}.` : '';
    return `- ${KIND_LABELS[e.kind]} at ${e.occurredAt}: ${e.detail}${who}`;
  });
  return `Someone on ${hostname} tried to stop or change the Breeze agent.\n${lines.join('\n')}`;
}

/**
 * Raise (or absorb into a recent open) tamper alert for the device. Runs in
 * the caller's DB context; callers wrap it in withDbTransaction with the catch
 * outside. Returns the new alert id, or null when deduped or not inserted.
 */
export async function raiseTamperAlert(
  device: { id: string; orgId: string },
  events: readonly TamperEvent[],
  now: Date = new Date(),
): Promise<string | null> {
  if (events.length === 0) return null;

  const [recent] = await db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(
      eq(alerts.deviceId, device.id),
      eq(alerts.configItemName, TAMPER_ALERT_CONFIG_ITEM),
      // A dismissed or resolved alert does not swallow new tampering.
      inArray(alerts.status, ['active', 'acknowledged', 'suppressed']),
      gte(alerts.triggeredAt, new Date(now.getTime() - TAMPER_ALERT_DEDUPE_MS)),
    ))
    .orderBy(desc(alerts.triggeredAt))
    .limit(1);
  if (recent) return null;

  const [row] = await db
    .select({ hostname: devices.hostname, displayName: devices.displayName })
    .from(devices)
    .where(eq(devices.id, device.id))
    .limit(1);
  const hostname = row?.displayName ?? row?.hostname ?? 'this device';

  return createSourcedAlert({
    deviceId: device.id,
    orgId: device.orgId,
    severity: 'high',
    title: `Breeze agent tampering on ${hostname}`,
    message: tamperAlertMessage(hostname, events),
    context: {
      source: 'agent_tamper',
      events: events.map((e) => ({ ...e })),
    },
    configItemName: TAMPER_ALERT_CONFIG_ITEM,
    publisher: 'agent-tamper',
  });
}
