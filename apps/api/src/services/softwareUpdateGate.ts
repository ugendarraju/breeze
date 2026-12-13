/**
 * fork: "Ask user & update" (wave 1). Instead of closing the programs that hold
 * an update's files, the API queues a `software_update_gate` command. The agent
 * asks the signed-in user (legacy MB_YESNO prompt), waits for idle or the
 * deadline, and answers ONCE:
 *
 *   completed, stdout = {"gate":"go","reason":"close_now"|"idle"|"deadline"|"nobody_signed_in"}
 *   completed, stdout = {"gate":"cancelled"}
 *   failed (an agent without the gate: "unknown command type: software_update_gate")
 *
 * On `go` the API dispatches the guarded update script, built ONLY from the
 * packages stored on the gate row and the answer's enum reason, as the
 * technician who asked (so claim-time revalidation re-checks that person).
 * Nothing else from the agent's answer is used. An old agent gets today's
 * guarded Update in 'wait' mode instead.
 *
 * Wave-1 timings are fixed here; settings come in wave 2.
 */
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deviceCommands, devices } from '../db/schema';
import { requestLikeFromSnapshot, writeAuditEvent } from './auditEvents';
import {
  GATE_CANCEL_COMMAND_TYPE,
  UPDATE_PROVENANCE,
  buildGuardedUpdateScript,
  gateHeaderLine,
  gatePackagesFrom,
  updateTimeoutSeconds,
  type GuardedPackage,
  type UpdateMode,
} from './softwareGuardedUpdate';

export const GATE_DEADLINE_MS = 8 * 60 * 60_000;
export const GATE_IDLE_MINUTES = 15;
export const GATE_MAX_POSTPONES = 3;
export const GATE_POSTPONE_MINUTES = 60;
export const GATE_ASK_TIMEOUT_MINUTES = 10;
/** How long the update a gate triggers may wait for the device to pick it up. */
const GATE_UPDATE_DELIVER_WITHIN_MS = 60 * 60_000;

export const GATE_REASONS = ['close_now', 'idle', 'deadline', 'nobody_signed_in'] as const;
export type GateReason = (typeof GATE_REASONS)[number];

/**
 * The gate command's payload. The agent contract is packages[{packageId,name}],
 * programs, deadlineAt and the four timings; `folder` (per package) and
 * `issuedAt` are server-only and ignored by the agent. No operator-typed text
 * goes on it: names come from inventory, programs from the detect script.
 */
export function buildGatePayload(
  targets: GuardedPackage[],
  programs: string[],
  now: Date = new Date()
): Record<string, unknown> {
  return {
    packages: targets.map((t) => ({ packageId: t.packageId, name: t.name, folder: t.folder })),
    programs: [...new Set(programs)],
    deadlineAt: new Date(now.getTime() + GATE_DEADLINE_MS).toISOString(),
    idleMinutes: GATE_IDLE_MINUTES,
    maxPostpones: GATE_MAX_POSTPONES,
    postponeMinutes: GATE_POSTPONE_MINUTES,
    askTimeoutMinutes: GATE_ASK_TIMEOUT_MINUTES,
    issuedAt: now.toISOString(),
  };
}

const gateAnswerSchema = z.union([
  z.object({ gate: z.literal('go'), reason: z.enum(GATE_REASONS) }),
  z.object({ gate: z.literal('cancelled') }),
]);

/** The agent's answer, read from the first non-empty stdout line; anything else is null. */
export function parseGateAnswer(stdout: string | null | undefined): { gate: 'go'; reason: GateReason } | { gate: 'cancelled' } | null {
  const line = (stdout ?? '').split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '');
  if (!line) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = gateAnswerSchema.safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data.gate === 'go' ? { gate: 'go', reason: parsed.data.reason } : { gate: 'cancelled' };
}

export type GateFollowUp = { mode: UpdateMode; graceful: boolean; reason: GateReason | 'agent_unsupported' };

/**
 * What a gate result asks the API to do, or null for nothing. `close_now` is the
 * user's own choice after being told to save, so it force-closes at once; the
 * unattended reasons ask apps to close first (graceful close).
 */
export function gateFollowUp(
  status: string,
  stdout: string | null | undefined,
  error: string | null | undefined
): GateFollowUp | null {
  if (status === 'completed') {
    const answer = parseGateAnswer(stdout);
    if (!answer || answer.gate !== 'go') return null;
    return { mode: 'force', graceful: answer.reason !== 'close_now', reason: answer.reason };
  }
  if (status === 'failed' && typeof error === 'string' && /unknown command type/i.test(error)) {
    return { mode: 'wait', graceful: false, reason: 'agent_unsupported' };
  }
  return null;
}

/**
 * After the gate's result commits, dispatch the guarded update it asks for, as
 * the technician who queued the gate. Skipped when the technician has since
 * cancelled the gate, when this gate already dispatched one, or when the device
 * can no longer take it. Never throws.
 */
export function scheduleGateUpdateDispatch(params: {
  gateCommandId: string;
  deviceId: string;
  payload: unknown;
  requesterId: string | null;
  followUp: GateFollowUp;
}): void {
  const { gateCommandId, deviceId, payload, requesterId, followUp } = params;
  runAfterDbContextCommit('software.update_gate.dispatch', async () => {
    try {
      const packages = gatePackagesFrom(payload);
      if (packages.length === 0 || !requesterId) {
        console.warn('[softwareUpdateGate] gate answered but has no packages or requester; nothing dispatched', { gateCommandId, deviceId });
        return;
      }
      const header = gateHeaderLine(gateCommandId);
      // Throws on an invalid id or unsafe folder: the stored row is the only input.
      const content = buildGuardedUpdateScript(packages, followUp.mode, {
        graceful: followUp.graceful,
        gateCommandId,
        gateReason: followUp.reason,
      });

      const { dispatchScriptToDevice } = await import('./scriptDispatch');
      const { deliverDeferredDispatch } = await import('./scriptDeferredDelivery');
      const outcome = await runOutsideDbContext(() =>
        withSystemDbAccessContext(async () => {
          const [device] = await db
            .select({
              id: devices.id,
              orgId: devices.orgId,
              osType: devices.osType,
              status: devices.status,
              agentId: devices.agentId,
              hostname: devices.hostname,
              siteId: devices.siteId,
              customFields: devices.customFields,
            })
            .from(devices)
            .where(eq(devices.id, deviceId))
            .limit(1);
          if (!device || device.osType !== 'windows' || device.status === 'decommissioned') return { skipped: 'device' as const };

          const [cancel] = await db
            .select({ id: deviceCommands.id })
            .from(deviceCommands)
            .where(and(
              eq(deviceCommands.deviceId, deviceId),
              eq(deviceCommands.type, GATE_CANCEL_COMMAND_TYPE),
              sql`${deviceCommands.payload}->>'gateCommandId' = ${gateCommandId}`
            ))
            .limit(1);
          if (cancel) return { skipped: 'cancelled' as const };

          const [already] = await db
            .select({ id: deviceCommands.id })
            .from(deviceCommands)
            .where(and(
              eq(deviceCommands.deviceId, deviceId),
              eq(deviceCommands.type, 'script'),
              sql`${deviceCommands.payload}->>'scriptId' = ${UPDATE_PROVENANCE}`,
              sql`strpos(${deviceCommands.payload}->>'content', ${header}) > 0`
            ))
            .limit(1);
          if (already) return { skipped: 'duplicate' as const };

          const created = await dispatchScriptToDevice({
            device,
            source: { kind: 'raw', content, language: 'powershell', provenance: UPDATE_PROVENANCE },
            runAs: 'system',
            timeoutSeconds: updateTimeoutSeconds(packages.length),
            hangWatch: true,
            triggerType: 'manual',
            triggeredBy: requesterId,
            createdBy: requesterId,
            offlinePolicy: { kind: 'queue', deliverWithinMs: GATE_UPDATE_DELIVER_WITHIN_MS },
            deferDelivery: true,
          });
          return { created, orgId: device.orgId };
        })
      );
      if ('skipped' in outcome) {
        console.info('[softwareUpdateGate] gate update not dispatched', { gateCommandId, deviceId, skipped: outcome.skipped });
        return;
      }
      const delivered = await deliverDeferredDispatch(outcome.created, { deviceId, caller: 'software_update_gate' });
      writeAuditEvent(requestLikeFromSnapshot({}), {
        orgId: outcome.orgId,
        action: 'device.software.update_gate.dispatch',
        resourceType: 'device',
        resourceId: deviceId,
        actorId: requesterId,
        details: {
          gateCommandId,
          reason: followUp.reason,
          mode: followUp.mode,
          graceful: followUp.graceful,
          packages: packages.map((p) => p.packageId),
          commandId: delivered.ok ? delivered.commandId : null,
          error: delivered.ok ? null : delivered.error,
        },
        result: delivered.ok ? 'success' : 'failure',
      });
      if (!delivered.ok) {
        console.error('[softwareUpdateGate] gate update dispatch refused', { gateCommandId, deviceId, code: delivered.code, error: delivered.error });
      }
    } catch (err) {
      console.error('[softwareUpdateGate] gate update dispatch failed', {
        gateCommandId,
        deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
