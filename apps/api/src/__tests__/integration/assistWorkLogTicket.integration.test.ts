/**
 * fork: the Breeze Assist work-log ticket, end to end on real Postgres.
 *
 * The D:\test example: the person asks Assist to create D:\test and share it.
 * At the `extended` level that is two PAM-governed calls (file_operations
 * mkdir, then execute_command New-SmbShare), each approved by a named
 * technician. The session must end with ONE resolved [Assist] ticket linked to
 * the device, requested by the signed-in person, with one internal note per
 * action naming the approver.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/assistWorkLogTicket.integration.test.ts
 */
import './setup';
import { randomUUID } from 'crypto';
import { and, asc, eq, like } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { aiMessages, aiSessions, aiToolExecutions, devices, elevationRequests } from '../../db/schema';
import { ticketComments, tickets } from '../../db/schema/portal';
import { decideHelperToolAction } from '../../services/pamToolActionGovernance';
import { syncAssistWorkLog } from '../../services/assistWorkLog/sync';
import { tenant, type Tenant } from './caughtQueryFixtures';
import { createUser } from './db-utils';
import { getTestDb } from './setup';

const RUN = !!process.env.DATABASE_URL;

let t: Tenant;
let sessionId: string;
let techId: string;
const REQUEST = 'Please create a folder D:\\test and share it on the network as "test"';

beforeEach(async () => {
  if (!RUN) return;
  t = await tenant();
  // The subject uses the device row's hostname; keep it equal to the snapshot's, as in production.
  await getTestDb().update(devices).set({ hostname: 'ASUS-ROG' }).where(eq(devices.id, t.deviceId));
  const tech = await createUser({ partnerId: t.partnerId, orgId: t.orgId, email: `tech-${randomUUID()}@worklog.test`, name: 'Jane Tech' });
  techId = tech.id;
  const [s] = await getTestDb()
    .insert(aiSessions)
    .values({
      orgId: t.orgId,
      userId: null,
      deviceId: t.deviceId,
      model: 'worklog-model',
      title: 'Create and share D:\\test',
      contextSnapshot: { source: 'helper', permissionLevel: 'extended', deviceId: t.deviceId, hostname: 'ASUS-ROG', helperUser: 'Asha Rao' },
    })
    .returning({ id: aiSessions.id });
  sessionId = s!.id;
  await getTestDb().insert(aiMessages).values({ sessionId, role: 'user', content: REQUEST, createdAt: new Date(Date.now() - 60_000) });
});

/** A helper call through real PAM governance, then approved by the technician and run. */
async function approvedAndRun(toolName: string, toolInput: Record<string, unknown>, result: { ok: boolean; output: unknown }) {
  const [exec] = await getTestDb()
    .insert(aiToolExecutions)
    .values({ sessionId, toolName: `mcp__breeze__${toolName}`, toolInput, status: 'pending' })
    .returning({ id: aiToolExecutions.id });
  const executionId = exec!.id;
  expect(await decideHelperToolAction({
    orgId: t.orgId, deviceId: t.deviceId, executionId, toolName, toolInput, riskTier: 3, subjectUsername: 'ASUS-ROG',
  })).toBe('pending');
  const approvedAt = new Date();
  await getTestDb()
    .update(elevationRequests)
    .set({ status: 'approved', approvedAt, approvedByUserId: techId })
    .where(eq(elevationRequests.executionId, executionId));
  await getTestDb()
    .update(aiToolExecutions)
    .set({
      status: result.ok ? 'completed' : 'failed',
      approvedBy: techId,
      approvedAt,
      toolOutput: result.output as Record<string, unknown>,
      errorMessage: result.ok ? null : 'Access is denied',
      durationMs: 800,
      completedAt: new Date(),
    })
    .where(eq(aiToolExecutions.id, executionId));
  return executionId;
}

async function sessionTickets() {
  return getTestDb()
    .select({ id: tickets.id, subject: tickets.subject, status: tickets.status, deviceId: tickets.deviceId, submitterName: tickets.submitterName, orgId: tickets.orgId })
    .from(tickets)
    .where(and(eq(tickets.orgId, t.orgId), eq(tickets.deviceId, t.deviceId)));
}

describe.skipIf(!RUN)('Assist work-log ticket (real Postgres)', () => {
  it('D:\\test: mkdir + New-SmbShare approved by a technician give one resolved ticket with two notes', async () => {
    await approvedAndRun('file_operations', { action: 'mkdir', path: 'D:\\test' }, { ok: true, output: { success: true, path: 'D:\\test' } });
    // A directory listing in between is a read: never logged.
    await approvedAndRun('file_operations', { action: 'list', path: 'D:\\' }, { ok: true, output: { entries: ['test'] } });
    expect(await syncAssistWorkLog(sessionId)).toMatchObject({ kind: 'synced', created: true, appended: 1 });

    await approvedAndRun('execute_command', {
      commandType: 'script', script: 'New-SmbShare -Name test -Path D:\\test -FullAccess Everyone',
    }, { ok: true, output: { stdout: 'Name ScopeName Path\ntest *         D:\\test' } });
    expect(await syncAssistWorkLog(sessionId, { settle: true })).toMatchObject({ kind: 'synced', created: false, appended: 1, status: 'resolved' });

    const rows = await sessionTickets();
    expect(rows).toHaveLength(1);
    const ticket = rows[0]!;
    expect(ticket).toMatchObject({ subject: '[Assist] ASUS-ROG: Create and share D:\\test', status: 'resolved', deviceId: t.deviceId, submitterName: 'Asha Rao' });

    const notes = await getTestDb()
      .select({ content: ticketComments.content, isPublic: ticketComments.isPublic, commentType: ticketComments.commentType })
      .from(ticketComments)
      .where(and(eq(ticketComments.ticketId, ticket.id), eq(ticketComments.commentType, 'internal'), like(ticketComments.content, 'Assist action:%')))
      .orderBy(asc(ticketComments.createdAt));
    expect(notes).toHaveLength(2);
    expect(notes.every((n) => n.isPublic === false)).toBe(true);
    expect(notes[0]!.content).toContain('file_operations (mkdir), succeeded');
    expect(notes[0]!.content).toContain(`Asha Rao asked: "${REQUEST}"`);
    expect(notes[0]!.content).toContain('Approved by Jane Tech');
    expect(notes[1]!.content).toContain('execute_command (script), succeeded');
    expect(notes[1]!.content).toContain('New-SmbShare -Name test');
    expect(notes[1]!.content).toContain('Approved by Jane Tech');

    // The link lives in the session snapshot, beside the keys it already had.
    const [session] = await getTestDb().select({ snap: aiSessions.contextSnapshot }).from(aiSessions).where(eq(aiSessions.id, sessionId));
    expect(session!.snap).toMatchObject({ helperUser: 'Asha Rao', assistWorkLog: { ticketId: ticket.id } });

    // Re-running changes nothing.
    expect(await syncAssistWorkLog(sessionId, { settle: true })).toMatchObject({ kind: 'synced', appended: 0 });
    expect(await sessionTickets()).toHaveLength(1);
  });

  it('a failed action reopens the ticket at the end of the turn', async () => {
    await approvedAndRun('file_operations', { action: 'mkdir', path: 'D:\\test' }, { ok: true, output: { success: true } });
    expect(await syncAssistWorkLog(sessionId, { settle: true })).toMatchObject({ status: 'resolved' });
    await approvedAndRun('execute_command', { commandType: 'script', script: 'New-SmbShare -Name test -Path D:\\test' }, { ok: false, output: { error: 'Access is denied' } });
    expect(await syncAssistWorkLog(sessionId, { settle: true })).toMatchObject({ status: 'open' });
    const [ticket] = await sessionTickets();
    expect(ticket!.status).toBe('open');
  });

  it('two parallel syncs make one ticket', async () => {
    await approvedAndRun('file_operations', { action: 'mkdir', path: 'D:\\test' }, { ok: true, output: { success: true } });
    await Promise.all([syncAssistWorkLog(sessionId), syncAssistWorkLog(sessionId)]);
    expect(await sessionTickets()).toHaveLength(1);
  });
});
