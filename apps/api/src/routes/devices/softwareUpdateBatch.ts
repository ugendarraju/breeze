/**
 * fork: guarded Windows software updates (single, bulk and "Close & update").
 *
 * POST /devices/:id/software/update-batch
 *   1. resolves each requested package to its exact winget id and install folder;
 *   2. runs a short read-only detect script to find the programs holding each
 *      package's files (online devices, ~45 s at most);
 *   3. sends ONE notification to the person signed in to the device naming the
 *      updates and, if any, the programs to close (via the user helper);
 *   4. dispatches ONE update script for the whole batch that updates unblocked
 *      packages first and then waits for (or, mode 'force', stops) the blockers.
 * An offline device, or a caller without scripts.execute, falls back to the
 * plain queued `software_update` command per package (no detection/notice).
 *
 * mode 'ask' (fork, wave 1): when programs hold the files, step 3/4 become ONE
 * `software_update_gate` command instead: the agent asks the signed-in user and
 * answers when it is time to update; the result handler then dispatches the
 * update (services/softwareUpdateGate.ts). No blockers: exactly mode 'wait'.
 *
 * POST /devices/:id/software/update-gate/:commandId/cancel — the technician
 * withdraws a gate (an undelivered one is cancelled in place, a delivered one
 * gets a `software_update_gate_cancel`).
 *
 * GET /devices/:id/software/update-status — the latest update state per
 * package over the last day (queued / running / succeeded / up to date /
 * blocked / failed with a one-line reason), for the Software tab's live status.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { and, desc, eq, gte, inArray, or, sql } from 'drizzle-orm';
import { zValidator } from '../../lib/validation';
import { authMiddleware, requireMfa, requireScope, requirePermission } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { deviceCommands, softwareInventory } from '../../db/schema';
import { getDeviceWithOrgCheck, canAccessDeviceSite } from './helpers';
import { CommandTypes, queueCommandForExecution, waitForCommandResult } from '../../services/commandQueue';
import { writeRouteAudit } from '../../services/auditEvents';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { softwareActionPayloadSchema } from '../../services/softwareActionPayload';
import { applyWindowsUpdateTarget, resolveWindowsUpdatePackageId } from '../../services/softwareUpdateTarget';
import { dispatchScriptToDevice, type DispatchScriptResult } from '../../services/scriptDispatch';
import { deliverDeferredDispatch } from '../../services/scriptDeferredDelivery';
import {
  DETECT_PROVENANCE,
  DETECT_TIMEOUT_SECONDS,
  UPDATE_PROVENANCE,
  buildDetectScript,
  buildGuardedUpdateScript,
  buildUserNotification,
  deriveUpdateStatuses,
  gatePackagesFrom,
  parseMarkers,
  resolveAppFolder,
  updateTimeoutSeconds,
  type GuardedPackage,
  type UpdateMode,
} from '../../services/softwareGuardedUpdate';
import { GATE_DEADLINE_MS, buildGatePayload } from '../../services/softwareUpdateGate';

export const softwareUpdateBatchRoutes = new Hono();

softwareUpdateBatchRoutes.use('*', authMiddleware);

const DETECT_WAIT_MS = 45_000;
const NOTIFY_DELIVER_WITHIN_MS = 15 * 60_000;
const STATUS_WINDOW_MS = 24 * 60 * 60_000;

const updateBatchSchema = z
  .object({
    items: z.array(softwareActionPayloadSchema.omit({ version: true })).min(1).max(50),
    mode: z.enum(['wait', 'force', 'ask']).default('wait'),
  })
  .strict();

type Skipped = { name: string; reason: 'package_unresolved' };

softwareUpdateBatchRoutes.post(
  '/:id/software/update-batch',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', updateBatchSchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const { items, mode: requestedMode } = c.req.valid('json') as { items: Array<{ name: string; packageId?: string }>; mode: UpdateMode | 'ask' };
    // 'ask' runs like 'wait' unless programs hold the files (then a gate asks the user).
    const mode: UpdateMode = requestedMode === 'force' ? 'force' : 'wait';
    const permissions = c.get('permissions') as UserPermissions | undefined;

    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) return c.json({ error: 'Device not found' }, 404);
    if (!canAccessDeviceSite(device, permissions)) return c.json({ error: 'Access to this site denied' }, 403);
    if (device.status === 'decommissioned') {
      return c.json({ error: 'Cannot send commands to a decommissioned device' }, 400);
    }
    if (device.osType !== 'windows') {
      return c.json({ error: 'Batch software updates are only available on Windows devices.' }, 422);
    }

    // 1. Exact winget id + install folder per package.
    const targets: GuardedPackage[] = [];
    const skipped: Skipped[] = [];
    for (const item of items) {
      const resolved = await resolveWindowsUpdatePackageId(deviceId, item.name, item.packageId);
      if (!resolved) {
        skipped.push({ name: item.name, reason: 'package_unresolved' });
        continue;
      }
      if (targets.some((t) => t.packageId.toLowerCase() === resolved.packageId.toLowerCase())) continue;
      const [row] = await db
        .select({ installLocation: softwareInventory.installLocation, uninstallString: softwareInventory.uninstallString })
        .from(softwareInventory)
        .where(and(eq(softwareInventory.deviceId, deviceId), eq(softwareInventory.name, item.name)))
        .limit(1);
      targets.push({ packageId: resolved.packageId, name: item.name, folder: row ? resolveAppFolder(row) : null });
    }
    if (targets.length === 0) {
      return c.json(
        { error: 'Could not determine the exact winget package for any of these updates, so nothing was sent.', code: 'PACKAGE_UNRESOLVED', skipped },
        422
      );
    }

    // Open prompts this request withdrew (Close & update / a new Ask), for the audit.
    let withdrawnGates: string[] = [];
    const audit = (details: Record<string, unknown>) =>
      writeRouteAudit(c, {
        orgId: device.orgId,
        action: 'device.software.update_batch.queue',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname,
        details: {
          mode: requestedMode,
          packages: targets.map((t) => t.packageId),
          skipped: skipped.map((s) => s.name),
          ...(withdrawnGates.length > 0 ? { withdrawnGates } : {}),
          ...details,
        },
      });

    // Plain queued software_update per package: no detection, no notice.
    const queuePlain = async (reason: 'offline' | 'no_script_permission') => {
      const commandIds: string[] = [];
      for (const target of targets) {
        const payload: Record<string, unknown> = { name: target.name, source: 'device_software_tab' };
        applyWindowsUpdateTarget(payload, target.name, target.packageId);
        const queued = await queueCommandForExecution(deviceId, CommandTypes.SOFTWARE_UPDATE, payload, {
          userId: auth.user.id,
          preferHeartbeat: false,
        });
        if (queued.command) commandIds.push(queued.command.id);
      }
      audit({ delivery: 'queued', reason, commandIds });
      return c.json({
        success: true,
        delivery: 'queued',
        reason,
        commandIds,
        packages: targets.map((t) => ({ name: t.name, packageId: t.packageId, programs: [] as string[] })),
        skipped,
        notified: false,
      });
    };

    const dispatch = async (content: string, provenance: string, timeoutSeconds: number, hangWatch = false): Promise<DispatchScriptResult> => {
      const created = await runOutsideDbContext(() =>
        withSystemDbAccessContext(() =>
          dispatchScriptToDevice({
            device,
            source: { kind: 'raw', content, language: 'powershell', provenance },
            runAs: 'system',
            timeoutSeconds,
            // fork: only the update run is watched for installers stuck on a hidden dialog.
            ...(hangWatch ? { hangWatch: true } : {}),
            triggerType: 'manual',
            triggeredBy: auth.user.id,
            createdBy: auth.user.id,
            offlinePolicy: { kind: 'reject' },
            deferDelivery: true,
          })
        )
      );
      return deliverDeferredDispatch(created, { deviceId, caller: provenance });
    };

    // Delivery-time revalidation checks scripts.execute against the requester.
    const canRunScripts = !!permissions
      && hasPermission(permissions, PERMISSIONS.SCRIPTS_EXECUTE.resource, PERMISSIONS.SCRIPTS_EXECUTE.action);
    if (!canRunScripts) {
      if (requestedMode === 'force') {
        return c.json({ error: 'Close & update needs permission to run scripts on devices.', code: 'SCRIPTS_PERMISSION_REQUIRED' }, 403);
      }
      // The update a gate triggers is a SYSTEM script run as this technician.
      if (requestedMode === 'ask') {
        return c.json({ error: 'Ask user & update needs permission to run scripts on devices.', code: 'SCRIPTS_PERMISSION_REQUIRED' }, 403);
      }
      return queuePlain('no_script_permission');
    }

    // 2. Which programs hold each package's files right now.
    const programsById = new Map<string, string[]>();
    let detection: 'done' | 'timeout' | 'not_needed' = 'not_needed';
    if (targets.some((t) => t.folder)) {
      const detect = await dispatch(buildDetectScript(targets), DETECT_PROVENANCE, DETECT_TIMEOUT_SECONDS);
      if (!detect.ok) {
        if (detect.code === 'device_offline') {
          if (mode === 'force') return c.json({ error: 'The device is offline.', code: 'device_offline' }, 409);
          return queuePlain('offline');
        }
        return c.json({ error: detect.error, code: detect.code }, detect.code === 'maintenance_suppressed' ? 409 : 400);
      }
      const finished = await runOutsideDbContext(() => waitForCommandResult(detect.commandId, DETECT_WAIT_MS));
      const result = finished.result as { stdout?: string } | null | undefined;
      if (finished.status === 'completed' && result) {
        detection = 'done';
        for (const marker of parseMarkers(result.stdout).detect) programsById.set(marker.packageId, marker.programs);
      } else {
        detection = 'timeout';
      }
    }
    const blockers = targets
      .map((t) => ({ name: t.name, packageId: t.packageId, programs: programsById.get(t.packageId) ?? [] }))
      .filter((b) => b.programs.length > 0);

    // Close & update cancels a waiting prompt for these packages first, and a
    // new Ask replaces it (design: "A second batch"). Otherwise the old gate
    // would still fire later and close apps again for a finished update.
    // A new gate replaces EVERY open gate: the agent holds one gate per device
    // and cancels the old one itself, so the old gate's packages move into the
    // new one instead of being dropped.
    const queuesGate = requestedMode === 'ask' && blockers.length > 0;
    let replacedGates: Array<{ id: string; payload: unknown }> = [];
    if (requestedMode === 'force' || requestedMode === 'ask') {
      replacedGates = await withdrawOpenGates(deviceId, queuesGate ? null : targets.map((t) => t.packageId), auth.user.id, device.orgId);
      withdrawnGates = replacedGates.map((g) => g.id);
    }

    // 3'. 'ask' with programs to close: one gate for the whole batch, no notice
    // (the agent's own prompt tells the user). The update follows the answer.
    if (queuesGate) {
      const now = new Date();
      const gateTargets = [...targets];
      const gatePrograms = blockers.flatMap((b) => b.programs);
      for (const old of replacedGates) {
        let carried = false;
        for (const pkg of gatePackagesFrom(old.payload)) {
          if (gateTargets.some((t) => t.packageId.toLowerCase() === pkg.packageId.toLowerCase())) continue;
          gateTargets.push(pkg);
          carried = true;
        }
        // Programs are per gate, not per package: keep them only for a gate whose packages moved over.
        const programs = (old.payload as Record<string, unknown> | null)?.programs;
        if (carried && Array.isArray(programs)) gatePrograms.push(...programs.filter((p): p is string => typeof p === 'string'));
      }
      const payload = buildGatePayload(gateTargets, gatePrograms, now);
      const queued = await withDbTransaction(() =>
        queueCommandForExecution(deviceId, CommandTypes.SOFTWARE_UPDATE_GATE, payload, {
          userId: auth.user.id,
          expectedOrgId: device.orgId,
          preferHeartbeat: false,
          // A gate delivered after its own deadline would close apps at once.
          offlinePolicy: { kind: 'queue', deliverWithinMs: GATE_DEADLINE_MS },
        })
      );
      if (!queued.command) {
        return c.json({ error: queued.error ?? 'Could not queue the update prompt.', code: 'GATE_NOT_QUEUED' }, 400);
      }
      audit({ delivery: 'ask', commandId: queued.command.id, blockers, detection, deadlineAt: payload.deadlineAt });
      return c.json({
        success: true,
        delivery: 'ask',
        commandId: queued.command.id,
        deadlineAt: payload.deadlineAt,
        detection,
        packages: targets.map((t) => ({ name: t.name, packageId: t.packageId, programs: programsById.get(t.packageId) ?? [] })),
        skipped,
        notified: false,
      });
    }

    // 3. One notice for the person at the device. Best effort: needs the user helper.
    let notified = false;
    try {
      const notice = buildUserNotification(targets.map((t) => t.name), blockers, mode);
      const queued = await withDbTransaction(() =>
        queueCommandForExecution(
          deviceId,
          CommandTypes.NOTIFY_USER,
          { title: notice.title, body: notice.body, urgency: blockers.length > 0 ? 'critical' : 'normal' },
          { userId: auth.user.id, expectedOrgId: device.orgId, offlinePolicy: { kind: 'queue', deliverWithinMs: NOTIFY_DELIVER_WITHIN_MS } }
        )
      );
      notified = !!queued.command;
    } catch (err) {
      console.error('[softwareUpdateBatch] user notification failed', { deviceId, error: err instanceof Error ? err.message : String(err) });
    }

    // 4. One update script for the whole batch.
    const update = await dispatch(buildGuardedUpdateScript(targets, mode), UPDATE_PROVENANCE, updateTimeoutSeconds(targets.length), true);
    if (!update.ok) {
      if (update.code === 'device_offline' && mode === 'wait') return queuePlain('offline');
      return c.json({ error: update.error, code: update.code }, update.code === 'device_offline' || update.code === 'maintenance_suppressed' ? 409 : 400);
    }

    audit({ delivery: 'script', commandId: update.commandId, blockers, notified, detection });
    return c.json({
      success: true,
      delivery: 'script',
      commandId: update.commandId,
      detection,
      packages: targets.map((t) => ({ name: t.name, packageId: t.packageId, programs: programsById.get(t.packageId) ?? [] })),
      skipped,
      notified,
    });
  }
);

softwareUpdateBatchRoutes.get(
  '/:id/software/update-status',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) return c.json({ error: 'Device not found' }, 404);
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // Plain software_update commands, guarded update scripts, and user-prompt
    // gates (with their cancels) from the last day. The window covers the
    // gate's 8 h deadline.
    const rows = await db
      .select({
        id: deviceCommands.id,
        type: deviceCommands.type,
        status: deviceCommands.status,
        createdAt: deviceCommands.createdAt,
        completedAt: deviceCommands.completedAt,
        payload: deviceCommands.payload,
        result: deviceCommands.result,
      })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.deviceId, deviceId),
          gte(deviceCommands.createdAt, new Date(Date.now() - STATUS_WINDOW_MS)),
          or(
            inArray(deviceCommands.type, [
              CommandTypes.SOFTWARE_UPDATE,
              CommandTypes.SOFTWARE_UPDATE_GATE,
              CommandTypes.SOFTWARE_UPDATE_GATE_CANCEL,
            ]),
            and(eq(deviceCommands.type, 'script'), sql`${deviceCommands.payload}->>'scriptId' = ${UPDATE_PROVENANCE}`)
          )
        )
      )
      .orderBy(desc(deviceCommands.createdAt))
      .limit(100);

    return c.json({ packages: deriveUpdateStatuses(rows) });
  }
);

softwareUpdateBatchRoutes.post(
  '/:id/software/update-gate/:commandId/cancel',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    // Lowercase: the agent and the dispatch skip compare the id exactly.
    const gateCommandId = c.req.param('commandId')!.toLowerCase();
    if (!z.string().uuid().safeParse(gateCommandId).success) return c.json({ error: 'Invalid command id' }, 400);
    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) return c.json({ error: 'Device not found' }, 404);
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const [gate] = await db
      .select({ id: deviceCommands.id, status: deviceCommands.status })
      .from(deviceCommands)
      .where(and(
        eq(deviceCommands.id, gateCommandId),
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.type, CommandTypes.SOFTWARE_UPDATE_GATE)
      ))
      .limit(1);
    if (!gate) return c.json({ error: 'Update prompt not found' }, 404);
    if (gate.status !== 'pending' && gate.status !== 'sent') {
      return c.json({ error: 'This update prompt has already finished.', code: 'GATE_FINISHED' }, 409);
    }

    const audit = (details: Record<string, unknown>) =>
      writeRouteAudit(c, {
        orgId: device.orgId,
        action: 'device.software.update_gate.cancel',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname,
        details: { gateCommandId, ...details },
      });

    const outcome = await withdrawGate(deviceId, gateCommandId, gate.status, auth.user.id, device.orgId);
    if ('error' in outcome) {
      return c.json({ error: outcome.error ?? 'Could not cancel the update prompt.', code: 'GATE_CANCEL_NOT_QUEUED' }, 400);
    }
    if (outcome.created) audit(outcome.delivery === 'queued' ? { delivery: 'queued', commandId: outcome.commandId } : { delivery: outcome.delivery });
    return c.json(outcome.delivery === 'queued'
      ? { success: true, delivery: 'queued', commandId: outcome.commandId }
      : { success: true, delivery: outcome.delivery });
  }
);

type WithdrawOutcome =
  | { delivery: 'cancelled_in_place'; created: true }
  | { delivery: 'queued'; commandId: string; created: boolean }
  | { error: string | undefined };

/**
 * Withdraw one open gate: an undelivered one is cancelled in place (never
 * delivered); a delivered one gets a `software_update_gate_cancel` (reused if
 * one is already queued). The gate's result handler skips a gate that has a
 * cancel row, so the update it would trigger is never sent.
 */
async function withdrawGate(
  deviceId: string,
  gateCommandId: string,
  status: string,
  userId: string,
  orgId: string
): Promise<WithdrawOutcome> {
  if (status === 'pending') {
    const cancelled = await cancelDeviceCommands({
      result: { status: 'cancelled', reason: 'user_cancelled', cancelledBy: userId },
      where: and(
        eq(deviceCommands.id, gateCommandId),
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.status, 'pending')
      )!,
    });
    if (cancelled.length > 0) return { delivery: 'cancelled_in_place', created: true };
    // Claimed in the meantime: the agent has it, so ask it to cancel.
  }

  const [existing] = await db
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, deviceId),
      eq(deviceCommands.type, CommandTypes.SOFTWARE_UPDATE_GATE_CANCEL),
      sql`${deviceCommands.payload}->>'gateCommandId' = ${gateCommandId}`
    ))
    .limit(1);
  if (existing) return { delivery: 'queued', commandId: existing.id, created: false };

  const queued = await withDbTransaction(() =>
    queueCommandForExecution(deviceId, CommandTypes.SOFTWARE_UPDATE_GATE_CANCEL, { gateCommandId }, {
      userId,
      expectedOrgId: orgId,
      preferHeartbeat: false,
      offlinePolicy: { kind: 'queue', deliverWithinMs: GATE_DEADLINE_MS },
    })
  );
  if (!queued.command) return { error: queued.error };
  return { delivery: 'queued', commandId: queued.command.id, created: true };
}

/**
 * Withdraw every open gate on the device that covers one of these packages
 * (null: every open gate). Returns the gates withdrawn. A gate that cannot be
 * withdrawn is logged and left; its result handler still re-checks for a
 * cancel before updating.
 */
async function withdrawOpenGates(
  deviceId: string,
  packageIds: string[] | null,
  userId: string,
  orgId: string
): Promise<Array<{ id: string; payload: unknown }>> {
  const wanted = packageIds ? new Set(packageIds.map((id) => id.toLowerCase())) : null;
  const open = await db
    .select({ id: deviceCommands.id, status: deviceCommands.status, payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, deviceId),
      eq(deviceCommands.type, CommandTypes.SOFTWARE_UPDATE_GATE),
      inArray(deviceCommands.status, ['pending', 'sent'])
    ))
    .limit(50);
  const withdrawn: Array<{ id: string; payload: unknown }> = [];
  for (const gate of open) {
    if (wanted && !gatePackagesFrom(gate.payload).some((p) => wanted.has(p.packageId.toLowerCase()))) continue;
    const outcome = await withdrawGate(deviceId, gate.id, gate.status, userId, orgId);
    if ('error' in outcome) {
      console.warn('[softwareUpdateBatch] could not withdraw an open update prompt', { deviceId, gateCommandId: gate.id, error: outcome.error });
      continue;
    }
    withdrawn.push({ id: gate.id, payload: gate.payload });
  }
  return withdrawn;
}
