/**
 * fork: refresh a device's inventory after a software update finishes.
 *
 * The agent only re-sends its software list on its own schedule, so after a
 * successful update the Software tab kept offering "Update" for a package that
 * was already current. When an update run finishes (a guarded update script, or
 * a plain `software_update` that succeeded) the result handler calls this, and
 * once the result has committed one `refresh_inventory` is queued for the
 * device — skipped while another refresh for it is still pending or in flight,
 * so a batch of plain updates finishing together asks only once.
 */
import { and, desc, eq, gt, gte, inArray, or, sql } from 'drizzle-orm';
import { db, runAfterDbContextCommit, withSystemDbAccessContext } from '../db';
import { deviceCommands } from '../db/schema';
import { CommandTypes } from './commandTypes';
import { parseMarkers, UPDATE_PROVENANCE } from './softwareGuardedUpdate';

/** A refresh queued this recently and not yet finished covers a new request. */
const DEDUPE_WINDOW_MS = 10 * 60_000;

/** Did this command run a software update whose finish should refresh inventory? */
export function isFinishedSoftwareUpdate(
  command: { type: string; payload: unknown },
  resultStatus: string | undefined
): boolean {
  if (command.type === CommandTypes.SOFTWARE_UPDATE) return resultStatus === 'completed';
  // fork: any finished uninstall rescans. Uninstallers like 7-Zip's hand off to a
  // background copy and exit at once, so the agent's immediate check can call a
  // removal that is still running "failed"; the rescan shows what is really there.
  if (command.type === CommandTypes.SOFTWARE_UNINSTALL) {
    return resultStatus === 'completed' || resultStatus === 'failed';
  }
  if (command.type === 'script') {
    const payload = (command.payload ?? {}) as Record<string, unknown>;
    // A guarded run reports per package; any finish may have updated something.
    return payload.scriptId === UPDATE_PROVENANCE;
  }
  return false;
}

/** Queue one refresh_inventory for the device once the current transaction commits. */
export function scheduleInventoryRefreshAfterUpdate(deviceId: string): void {
  runAfterDbContextCommit('software.update.inventory_refresh', async () => {
    try {
      await withSystemDbAccessContext(async () => {
        const [inFlight] = await db
          .select({ id: deviceCommands.id })
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.deviceId, deviceId),
              eq(deviceCommands.type, CommandTypes.REFRESH_INVENTORY),
              inArray(deviceCommands.status, ['pending', 'sent']),
              gte(deviceCommands.createdAt, new Date(Date.now() - DEDUPE_WINDOW_MS))
            )
          )
          .limit(1);
        if (inFlight) return;
        // Imported lazily: the command queue pulls in the result-handler
        // registry, which imports this module.
        const { queueCommandForExecution } = await import('./commandQueue');
        const queued = await queueCommandForExecution(deviceId, CommandTypes.REFRESH_INVENTORY, {}, { preferHeartbeat: false });
        if (!queued.command) {
          console.warn('[softwareUpdate] inventory refresh not queued', { deviceId, error: queued.error });
        }
      });
    } catch (err) {
      // The scheduled inventory scan catches up anyway.
      console.error('[softwareUpdate] inventory refresh after update failed', {
        deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export const RESTART_NOTICE_TITLE = 'Restart to finish updates';
/** Updates older than this never trigger a restart notice. */
const RESTART_LOOKBACK_MS = 2 * 60 * 60_000;
/** Tags our notices: notify_user title and body are erased once delivered. */
export const RESTART_NOTICE_KIND = 'software_update_restart';
const RESTART_NOTICE_DELIVER_WITHIN_MS = 60 * 60_000;

/** The notice text for the packages that were updated. */
export function buildRestartNotice(names: string[]): { title: string; body: string } {
  const unique = [...new Set(names)];
  const list = unique.length > 3 ? `${unique.slice(0, 3).join(', ')} and ${unique.length - 3} more` : unique.join(', ');
  const body = `${list} ${unique.length === 1 ? 'was' : 'were'} updated. Please save your work and restart your computer to finish.`;
  return { title: RESTART_NOTICE_TITLE, body: body.slice(0, 2000) };
}

/** Package names a finished update command actually updated. */
export function updatedNames(command: { type: string; status: string; payload: unknown; result: unknown }): string[] {
  const payload = (command.payload ?? {}) as Record<string, unknown>;
  if (command.type === CommandTypes.SOFTWARE_UPDATE) {
    return command.status === 'completed' && typeof payload.name === 'string' ? [payload.name] : [];
  }
  const result = (command.result ?? {}) as Record<string, unknown>;
  const stdout = typeof result.stdout === 'string' ? result.stdout : null;
  return parseMarkers(stdout).update.filter((m) => m.outcome === 'updated').map((m) => m.name);
}

/**
 * fork: once every software update queued for the device has finished, ask the
 * person at it to restart, naming what was updated since the last such notice.
 * Updates still pending or running hold the notice back, so a batch gets one;
 * any finished update (failed ones too) re-checks, so a failing sibling can't
 * swallow it. Only updates from the last couple of hours count.
 */
export function scheduleRestartNoticeAfterUpdate(deviceId: string): void {
  runAfterDbContextCommit('software.update.restart_notice', async () => {
    try {
      await withSystemDbAccessContext(async () => {
        const since = new Date(Date.now() - RESTART_LOOKBACK_MS);
        const isUpdate = or(
          eq(deviceCommands.type, CommandTypes.SOFTWARE_UPDATE),
          and(eq(deviceCommands.type, 'script'), sql`${deviceCommands.payload}->>'scriptId' = ${UPDATE_PROVENANCE}`)
        );
        const [running] = await db
          .select({ id: deviceCommands.id })
          .from(deviceCommands)
          .where(and(eq(deviceCommands.deviceId, deviceId), inArray(deviceCommands.status, ['pending', 'sent']), gte(deviceCommands.createdAt, since), isUpdate))
          .limit(1);
        if (running) return;

        const [lastNotice] = await db
          .select({ createdAt: deviceCommands.createdAt })
          .from(deviceCommands)
          .where(and(
            eq(deviceCommands.deviceId, deviceId),
            eq(deviceCommands.type, CommandTypes.NOTIFY_USER),
            gte(deviceCommands.createdAt, since),
            sql`${deviceCommands.payload}->>'kind' = ${RESTART_NOTICE_KIND}`
          ))
          .orderBy(desc(deviceCommands.createdAt))
          .limit(1);
        const after = lastNotice?.createdAt && lastNotice.createdAt > since ? lastNotice.createdAt : since;

        const finished = await db
          .select({ type: deviceCommands.type, status: deviceCommands.status, payload: deviceCommands.payload, result: deviceCommands.result })
          .from(deviceCommands)
          .where(and(eq(deviceCommands.deviceId, deviceId), gt(deviceCommands.completedAt, after), isUpdate));
        const names = finished.flatMap(updatedNames);
        if (names.length === 0) return;

        const notice = buildRestartNotice(names);
        const { queueCommandForExecution } = await import('./commandQueue');
        const queued = await queueCommandForExecution(
          deviceId,
          CommandTypes.NOTIFY_USER,
          { title: notice.title, body: notice.body, urgency: 'normal', kind: RESTART_NOTICE_KIND },
          { preferHeartbeat: false, offlinePolicy: { kind: 'queue', deliverWithinMs: RESTART_NOTICE_DELIVER_WITHIN_MS } }
        );
        if (!queued.command) console.warn('[softwareUpdate] restart notice not queued', { deviceId, error: queued.error });
      });
    } catch (err) {
      console.error('[softwareUpdate] restart notice after update failed', {
        deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
