/**
 * fork: the Breeze Assist work-log ticket.
 *
 * Every change an Assist session makes on its computer (a PAM-governed tool
 * call: Tier 2+, see helperToolFilter.ts) is recorded on ONE ticket per
 * session: created on the first logged action, one internal note per action
 * after that, Resolved at the end of a turn when every logged action
 * succeeded, Open when any failed or was refused.
 *
 * No schema change: the session -> ticket link and the ids already logged live
 * in `ai_sessions.context_snapshot.assistWorkLog`, written with jsonb_set so
 * the snapshot's other keys (helperUser, clientTools, ...) are untouched.
 *
 * One system-scope transaction per sync, serialized per session by an
 * advisory lock, so parallel sibling tool calls (and the turn-end settle) can
 * never create two tickets or log a row twice; the ticket and the write-back
 * commit together. Callers never await it: `queueAssistWorkLogSync` and
 * `settleAssistWorkLog` swallow and report every failure so a work-log problem
 * can never break an Assist turn.
 */
import { and, asc, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { aiMessages, aiSessions, aiToolExecutions } from '../../db/schema/ai';
import { devices } from '../../db/schema/devices';
import { elevationRequests } from '../../db/schema/elevations';
import { tickets } from '../../db/schema/portal';
import { users } from '../../db/schema/users';
import { addTicketComment, changeTicketStatus, type TicketStatus } from '../ticketService';
import { ASSIST_ACTOR, createAssistWorkLogTicket } from '../deviceHelp/helpTicket';
import { captureException } from '../sentry';
import { isAssistWorkLogAction } from './classify';
import {
  entryOutcome,
  formatResolutionNote,
  formatWorkLogNote,
  scrubText,
  workLogActionLabel,
  type WorkLogEntry,
  type WorkLogOutcome,
} from './format';

/** Hard cap on the actions one session logs (the snapshot key stays small). */
export const MAX_LOGGED_ACTIONS = 500;

export interface LoggedAction {
  id: string;
  label: string;
  outcome: WorkLogOutcome;
}

export interface AssistWorkLogState {
  ticketId?: string;
  /** Ticketing is off for the org: stop trying for the rest of the session. */
  ticketingOff?: boolean;
  logged?: LoggedAction[];
  /** How many of `logged` a turn-end settle has already judged. */
  settledCount?: number;
}

export type AssistWorkLogSyncResult =
  | { kind: 'skipped'; reason: 'not_helper' | 'ticketing_off' | 'device_unavailable' | 'nothing_to_log' | 'limit_reached' }
  | { kind: 'synced'; ticketId: string; created: boolean; appended: number; status?: TicketStatus };

const TERMINAL_STATUSES = ['completed', 'failed', 'rejected'] as const;
const OPEN_STATUSES: ReadonlySet<TicketStatus> = new Set(['new', 'open', 'pending', 'on_hold']);
const SUMMARY_MAX_CHARS = 120;

function readState(snapshot: Record<string, unknown> | null): AssistWorkLogState {
  const raw = snapshot?.assistWorkLog;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const logged = Array.isArray(value.logged)
    ? value.logged.filter((a): a is LoggedAction => !!a && typeof a === 'object' && typeof (a as LoggedAction).id === 'string')
    : [];
  return {
    ...(typeof value.ticketId === 'string' ? { ticketId: value.ticketId } : {}),
    ...(value.ticketingOff === true ? { ticketingOff: true } : {}),
    logged,
    settledCount: typeof value.settledCount === 'number' ? value.settledCount : 0,
  };
}

async function writeState(sessionId: string, state: AssistWorkLogState): Promise<void> {
  await db
    .update(aiSessions)
    .set({
      contextSnapshot: sql`jsonb_set(coalesce(${aiSessions.contextSnapshot}, '{}'::jsonb), '{assistWorkLog}', ${JSON.stringify(state)}::jsonb, true)`,
    })
    .where(eq(aiSessions.id, sessionId));
}

const approver = alias(users, 'assist_worklog_exec_approver');
const elevationApprover = alias(users, 'assist_worklog_elevation_approver');
const elevationDenier = alias(users, 'assist_worklog_elevation_denier');

/** The session's PAM-governed executions that have finished, oldest first. */
async function readFinishedExecutions(sessionId: string) {
  return db
    .select({
      executionId: aiToolExecutions.id,
      toolName: aiToolExecutions.toolName,
      toolInput: aiToolExecutions.toolInput,
      toolOutput: aiToolExecutions.toolOutput,
      status: aiToolExecutions.status,
      errorMessage: aiToolExecutions.errorMessage,
      durationMs: aiToolExecutions.durationMs,
      createdAt: aiToolExecutions.createdAt,
      completedAt: aiToolExecutions.completedAt,
      executionApproverName: approver.name,
      executionApprovedAt: aiToolExecutions.approvedAt,
      elevationStatus: elevationRequests.status,
      elevationApproverName: elevationApprover.name,
      elevationApprovedAt: elevationRequests.approvedAt,
      elevationDeniedByName: elevationDenier.name,
      denialReason: elevationRequests.denialReason,
      metadata: elevationRequests.metadata,
    })
    .from(aiToolExecutions)
    .innerJoin(elevationRequests, eq(elevationRequests.executionId, aiToolExecutions.id))
    .leftJoin(approver, eq(approver.id, aiToolExecutions.approvedBy))
    .leftJoin(elevationApprover, eq(elevationApprover.id, elevationRequests.approvedByUserId))
    .leftJoin(elevationDenier, eq(elevationDenier.id, elevationRequests.deniedByUserId))
    .where(and(
      eq(aiToolExecutions.sessionId, sessionId),
      inArray(aiToolExecutions.status, [...TERMINAL_STATUSES]),
    ))
    .orderBy(asc(aiToolExecutions.createdAt));
}

/** The person's latest message at or before `at`: what they asked for. */
async function readUserRequest(sessionId: string, at: Date): Promise<string | null> {
  const [row] = await db
    .select({ content: aiMessages.content })
    .from(aiMessages)
    .where(and(eq(aiMessages.sessionId, sessionId), eq(aiMessages.role, 'user'), lte(aiMessages.createdAt, at)))
    .orderBy(desc(aiMessages.createdAt))
    .limit(1);
  return row?.content ?? null;
}

async function readFirstUserMessage(sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ content: aiMessages.content })
    .from(aiMessages)
    .where(and(eq(aiMessages.sessionId, sessionId), eq(aiMessages.role, 'user')))
    .orderBy(asc(aiMessages.createdAt))
    .limit(1);
  return row?.content ?? null;
}

/** The ticket subject's summary. The title is the person's first message, so it is scrubbed like every note. */
function summaryOf(title: string | null, firstMessage: string | null): string {
  const text = scrubText(title?.trim() || firstMessage?.split(/\r?\n/).find((l) => l.trim())?.trim() || 'Changes made by HelpPoint Assist');
  return text.length > SUMMARY_MAX_CHARS ? `${text.slice(0, SUMMARY_MAX_CHARS - 3)}...` : text;
}

/**
 * A ticket the log can still write to: present, not deleted, not merged away,
 * and in the organization the computer belongs to now (a ticket moved to
 * another customer, or a computer moved away from the ticket's customer, must
 * not keep receiving notes about this computer). Compared with the device's
 * current org rather than the org at creation, so an org merge that moves both
 * keeps the one ticket.
 */
async function usableTicket(ticketId: string | undefined, deviceOrgId: string | undefined): Promise<{ id: string; orgId: string; status: TicketStatus } | null> {
  if (!ticketId || !deviceOrgId) return null;
  const [row] = await db
    .select({ id: tickets.id, orgId: tickets.orgId, status: tickets.status, deletedAt: tickets.deletedAt, mergedIntoTicketId: tickets.mergedIntoTicketId })
    .from(tickets)
    .where(eq(tickets.id, ticketId))
    .limit(1);
  if (!row || row.deletedAt || row.mergedIntoTicketId || row.orgId !== deviceOrgId) return null;
  return { id: row.id, orgId: row.orgId, status: row.status as TicketStatus };
}

/**
 * Log every finished, not-yet-logged action of the session; with `settle`,
 * also set the ticket's status from the session's outcome. Runs in its own
 * system transaction (call it outside any request context).
 */
export async function syncAssistWorkLog(sessionId: string, opts: { settle?: boolean } = {}): Promise<AssistWorkLogSyncResult> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<AssistWorkLogSyncResult> => {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`assist-worklog:${sessionId}`}, 0))`);

    const [session] = await db
      .select({ id: aiSessions.id, deviceId: aiSessions.deviceId, title: aiSessions.title, contextSnapshot: aiSessions.contextSnapshot })
      .from(aiSessions)
      .where(eq(aiSessions.id, sessionId))
      .limit(1);
    const snapshot = (session?.contextSnapshot ?? null) as Record<string, unknown> | null;
    if (!session || !session.deviceId || snapshot?.source !== 'helper') return { kind: 'skipped', reason: 'not_helper' };

    const state = readState(snapshot);
    if (state.ticketingOff) return { kind: 'skipped', reason: 'ticketing_off' };
    const logged = state.logged ?? [];
    const loggedIds = new Set(logged.map((a) => a.id));

    const seen = new Set<string>();
    const fresh = (await readFinishedExecutions(sessionId)).filter((row) => {
      if (seen.has(row.executionId) || loggedIds.has(row.executionId)) return false;
      seen.add(row.executionId);
      return isAssistWorkLogAction(row.toolName, row.toolInput);
    });

    const room = MAX_LOGGED_ACTIONS - logged.length;
    if (fresh.length > 0 && room <= 0) return { kind: 'skipped', reason: 'limit_reached' };
    const toLog = fresh.slice(0, Math.max(room, 0));

    const [device] = await db.select({ orgId: devices.orgId }).from(devices).where(eq(devices.id, session.deviceId)).limit(1);
    let ticket = await usableTicket(state.ticketId, device?.orgId);
    if (toLog.length === 0 && (!opts.settle || !ticket)) return { kind: 'skipped', reason: 'nothing_to_log' };

    const requesterName = typeof snapshot.helperUser === 'string' && snapshot.helperUser.trim()
      ? snapshot.helperUser.trim()
      : typeof snapshot.hostname === 'string' && snapshot.hostname ? snapshot.hostname : 'the person on this computer';

    let created = false;
    if (!ticket) {
      const result = await createAssistWorkLogTicket(session.deviceId, {
        summary: summaryOf(session.title, await readFirstUserMessage(sessionId)),
        requesterName,
        sessionId,
      });
      if (!result.ok) {
        if (result.reason === 'ticketing_off') {
          await writeState(sessionId, { ...state, ticketingOff: true });
          return { kind: 'skipped', reason: 'ticketing_off' };
        }
        return { kind: 'skipped', reason: 'device_unavailable' };
      }
      // A merged or deleted ticket is replaced; its notes stay where they were.
      ticket = { id: result.ticketId, orgId: result.orgId, status: 'new' };
      created = true;
    }

    for (const row of toLog) {
      const metadata = (row.metadata ?? {}) as Record<string, unknown>;
      const entry: WorkLogEntry = {
        executionId: row.executionId,
        toolName: row.toolName,
        toolInput: row.toolInput,
        toolOutput: row.toolOutput,
        status: row.status as WorkLogEntry['status'],
        errorMessage: row.errorMessage,
        durationMs: row.durationMs,
        createdAt: row.createdAt,
        completedAt: row.completedAt,
        userRequest: await readUserRequest(sessionId, row.createdAt),
        executionApproverName: row.executionApproverName,
        executionApprovedAt: row.executionApprovedAt,
        elevationStatus: row.elevationStatus,
        elevationApproverName: row.elevationApproverName,
        elevationApprovedAt: row.elevationApprovedAt,
        elevationDeniedByName: row.elevationDeniedByName,
        denialReason: row.denialReason,
        ruleName: typeof metadata.pam_rule_name === 'string' ? metadata.pam_rule_name : null,
      };
      await addTicketComment(ticket.id, { content: formatWorkLogNote(entry, requesterName), isPublic: false }, ASSIST_ACTOR);
      logged.push({ id: entry.executionId, label: workLogActionLabel(entry), outcome: entryOutcome(entry) });
    }

    // Turn-end status, judged on the actions logged since the last settle only:
    // a turn whose actions all succeeded resolves the ticket, a turn with a
    // failure or refusal (re)opens it, and a turn that changed nothing leaves
    // a status a technician set alone.
    //
    // The status change runs in its own savepoint with the catch outside it
    // (CLAUDE.md withDbTransaction rule): a refused transition or a concurrent
    // technician edit must not roll back the notes and the new ticket above.
    // The turn stays unsettled, so the next settle tries again.
    let settledCount = Math.min(state.settledCount ?? 0, logged.length);
    let status: TicketStatus | undefined;
    if (opts.settle && logged.length > settledCount) {
      const turnActions = logged.slice(settledCount);
      const allSucceeded = turnActions.every((a) => a.outcome === 'succeeded');
      const currentStatus = ticket.status;
      const target: TicketStatus | undefined = allSucceeded
        ? (OPEN_STATUSES.has(currentStatus) ? 'resolved' : undefined)
        : (currentStatus === 'new' || currentStatus === 'resolved' ? 'open' : undefined);
      try {
        if (target) {
          const ticketId = ticket.id;
          await withDbTransaction(() => changeTicketStatus(
            ticketId,
            { status: target },
            target === 'resolved'
              ? { resolutionNote: formatResolutionNote(turnActions.map((a) => a.label), requesterName) }
              : {},
            ASSIST_ACTOR,
          ));
          status = target;
        }
        settledCount = logged.length;
      } catch (err) {
        report(err, sessionId);
      }
    }

    await writeState(sessionId, { ticketId: ticket.id, logged, settledCount });
    return { kind: 'synced', ticketId: ticket.id, created, appended: toLog.length, ...(status ? { status } : {}) };
  }, 'assist-worklog'));
}

function report(err: unknown, sessionId: string): void {
  console.error('[AssistWorkLog] sync failed for session', sessionId, err);
  captureException(err instanceof Error ? err : new Error(String(err)), undefined, { service: 'assistWorkLog' });
}

/** After an Assist tool call settles: log it (fire-and-forget, never throws). */
export async function queueAssistWorkLogSync(sessionId: string): Promise<void> {
  try {
    await syncAssistWorkLog(sessionId);
  } catch (err) {
    report(err, sessionId);
  }
}

/** At the end of an Assist turn or session: log what is left, then set the status (never throws). */
export async function settleAssistWorkLog(sessionId: string): Promise<void> {
  try {
    await syncAssistWorkLog(sessionId, { settle: true });
  } catch (err) {
    report(err, sessionId);
  }
}
