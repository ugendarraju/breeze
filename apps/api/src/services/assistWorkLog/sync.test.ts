import { beforeEach, describe, expect, it, vi } from 'vitest';

// A table-keyed fake of the Drizzle query builder: every select resolves to the
// rows `h.rows` holds for the table it reads `from`. The advisory lock is a
// per-key mutex held until the surrounding system transaction ends, like
// pg_advisory_xact_lock.
const h = vi.hoisted(() => ({
  rows: new Map<unknown, unknown[]>(),
  locks: new Map<string, Promise<void>>(),
  release: [] as Array<() => void>,
  createTicket: vi.fn(),
  addComment: vi.fn(),
  changeStatus: vi.fn(),
  captureException: vi.fn(),
  savepoints: 0,
  sessionRow: (() => ({})) as () => Record<string, unknown>,
}));

vi.mock('../../db', () => {
  const chain = (table: { current?: unknown }) => {
    const q: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'leftJoin', 'where', 'orderBy']) q[m] = () => q;
    q.from = (t: unknown) => { table.current = t; return q; };
    q.limit = async () => h.rows.get(table.current) ?? [];
    q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(h.rows.get(table.current) ?? []).then(res, rej);
    return q;
  };
  return {
    db: {
      select: () => chain({}),
      execute: async (query: { queryChunks: unknown[] }) => {
        const key = query.queryChunks.find((c) => typeof c === 'string' && c.startsWith('assist-worklog:')) as string;
        while (h.locks.has(key)) await h.locks.get(key);
        let release!: () => void;
        h.locks.set(key, new Promise<void>((r) => { release = r; }));
        h.release.push(() => { h.locks.delete(key); release(); });
      },
      update: () => ({
        set: (values: { contextSnapshot: { queryChunks: unknown[] } }) => ({
          where: async () => {
            const json = values.contextSnapshot.queryChunks.find((c) => typeof c === 'string' && c.startsWith('{')) as string;
            const session = h.sessionRow();
            session.contextSnapshot = { ...(session.contextSnapshot as object), assistWorkLog: JSON.parse(json) };
          },
        }),
      }),
    },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withDbTransaction: (fn: () => Promise<unknown>) => { h.savepoints += 1; return fn(); },
    withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
      try {
        return await fn();
      } finally {
        h.release.splice(0).forEach((r) => r());
      }
    },
  };
});
vi.mock('../ticketService', () => ({ addTicketComment: h.addComment, changeTicketStatus: h.changeStatus }));
vi.mock('../deviceHelp/helpTicket', () => ({
  ASSIST_ACTOR: { kind: 'system', source: 'inbound_email', name: 'HelpPoint Assist' },
  createAssistWorkLogTicket: h.createTicket,
}));
vi.mock('../sentry', () => ({ captureException: h.captureException }));

import { aiMessages, aiSessions, aiToolExecutions } from '../../db/schema/ai';
import { devices } from '../../db/schema/devices';
import { tickets } from '../../db/schema/portal';
import { settleAssistWorkLog, syncAssistWorkLog } from './sync';

type Row = Record<string, unknown>;
let session: Row;
let ticket: Row | null;
h.sessionRow = () => session;

const AT = new Date('2026-12-13T10:00:00Z');

function exec(id: string, over: Row = {}): Row {
  return {
    executionId: id,
    toolName: 'mcp__breeze__file_operations',
    toolInput: { action: 'mkdir', path: 'D:\\test' },
    toolOutput: { success: true },
    status: 'completed',
    errorMessage: null,
    durationMs: 900,
    createdAt: AT,
    completedAt: AT,
    executionApproverName: 'Jane Tech',
    executionApprovedAt: AT,
    elevationStatus: 'approved',
    elevationApproverName: 'Jane Tech',
    elevationApprovedAt: AT,
    elevationDeniedByName: null,
    denialReason: null,
    metadata: {},
    ...over,
  };
}

function setExecutions(rows: Row[]): void {
  h.rows.set(aiToolExecutions, rows);
}

beforeEach(() => {
  h.rows.clear();
  h.locks.clear();
  h.release = [];
  session = {
    id: 'sess-1', orgId: 'org-1', deviceId: 'dev-1', title: 'Create a shared folder',
    contextSnapshot: { source: 'helper', hostname: 'ASUS-ROG', helperUser: 'Asha Rao', clientTools: [{ name: 'x' }] },
  };
  ticket = null;
  h.rows.set(aiSessions, [session]);
  h.rows.set(aiMessages, [{ content: 'Create D:\\test and share it as "test"' }]);
  h.rows.set(tickets, []);
  h.rows.set(devices, [{ orgId: 'org-1' }]);
  setExecutions([]);
  h.createTicket.mockReset().mockImplementation(async () => {
    ticket = { id: 'ticket-1', orgId: 'org-1', status: 'new', deletedAt: null, mergedIntoTicketId: null };
    h.rows.set(tickets, [ticket]);
    return { ok: true, ticketId: 'ticket-1', orgId: 'org-1', ticketNumber: 'T-1' };
  });
  h.addComment.mockReset().mockResolvedValue({});
  h.changeStatus.mockReset().mockImplementation(async (_id: string, target: { status: string }) => {
    if (ticket) ticket.status = target.status;
  });
  h.captureException.mockReset();
  h.savepoints = 0;
});

describe('syncAssistWorkLog', () => {
  it('creates the ticket once, then only appends notes', async () => {
    setExecutions([exec('e1')]);
    const first = await syncAssistWorkLog('sess-1');
    expect(first).toMatchObject({ kind: 'synced', ticketId: 'ticket-1', created: true, appended: 1 });
    expect(h.createTicket).toHaveBeenCalledWith('dev-1', { summary: 'Create a shared folder', requesterName: 'Asha Rao', sessionId: 'sess-1' });
    expect(h.addComment).toHaveBeenCalledTimes(1);
    const [ticketId, comment, actor] = h.addComment.mock.calls[0]!;
    expect(ticketId).toBe('ticket-1');
    expect(comment.isPublic).toBe(false);
    expect(comment.content).toContain('Asha Rao asked: "Create D:\\test and share it as "test""');
    expect(comment.content).toContain('Approved by Jane Tech');
    expect(actor).toMatchObject({ kind: 'system', name: 'HelpPoint Assist' });

    // The snapshot's other keys survive the write-back.
    expect((session.contextSnapshot as Row).clientTools).toEqual([{ name: 'x' }]);
    expect((session.contextSnapshot as Row).helperUser).toBe('Asha Rao');

    setExecutions([exec('e1'), exec('e2', { toolName: 'mcp__breeze__execute_command', toolInput: { commandType: 'script', script: 'New-SmbShare -Name test -Path D:\\test' } })]);
    const second = await syncAssistWorkLog('sess-1');
    expect(second).toMatchObject({ kind: 'synced', ticketId: 'ticket-1', created: false, appended: 1 });
    expect(h.createTicket).toHaveBeenCalledTimes(1);
    expect(h.addComment).toHaveBeenCalledTimes(2);
    expect(h.addComment.mock.calls[1]![1].content).toContain('execute_command (script)');

    // Nothing new: no write.
    expect(await syncAssistWorkLog('sess-1')).toEqual({ kind: 'skipped', reason: 'nothing_to_log' });
    expect(h.addComment).toHaveBeenCalledTimes(2);
  });

  it('never logs read-only calls', async () => {
    setExecutions([exec('r1', { toolInput: { action: 'list', path: 'D:\\' } }), exec('r2', { toolInput: { action: 'read', path: 'C:\\a.txt' } })]);
    expect(await syncAssistWorkLog('sess-1')).toEqual({ kind: 'skipped', reason: 'nothing_to_log' });
    expect(h.createTicket).not.toHaveBeenCalled();
  });

  it('makes one ticket when two syncs run in parallel', async () => {
    setExecutions([exec('e1'), exec('e2')]);
    const [a, b] = await Promise.all([syncAssistWorkLog('sess-1'), syncAssistWorkLog('sess-1')]);
    expect(h.createTicket).toHaveBeenCalledTimes(1);
    expect(h.addComment).toHaveBeenCalledTimes(2);
    expect([a.kind, b.kind].sort()).toEqual(['skipped', 'synced']);
  });

  it('does not throw and stops trying when ticketing is off', async () => {
    h.createTicket.mockResolvedValue({ ok: false, reason: 'ticketing_off' });
    setExecutions([exec('e1')]);
    expect(await syncAssistWorkLog('sess-1')).toEqual({ kind: 'skipped', reason: 'ticketing_off' });
    expect((session.contextSnapshot as Row).assistWorkLog).toMatchObject({ ticketingOff: true });
    setExecutions([exec('e1'), exec('e2')]);
    expect(await syncAssistWorkLog('sess-1')).toEqual({ kind: 'skipped', reason: 'ticketing_off' });
    expect(h.createTicket).toHaveBeenCalledTimes(1);
    expect(h.addComment).not.toHaveBeenCalled();
  });

  it('skips sessions that are not Assist sessions', async () => {
    session.contextSnapshot = { source: 'web' };
    setExecutions([exec('e1')]);
    expect(await syncAssistWorkLog('sess-1')).toEqual({ kind: 'skipped', reason: 'not_helper' });
  });

  it('starts a new ticket when the old one was merged away', async () => {
    setExecutions([exec('e1')]);
    await syncAssistWorkLog('sess-1');
    ticket!.mergedIntoTicketId = 'ticket-survivor';
    h.createTicket.mockResolvedValueOnce({ ok: true, ticketId: 'ticket-2', orgId: 'org-1', ticketNumber: 'T-2' });
    setExecutions([exec('e1'), exec('e2')]);
    expect(await syncAssistWorkLog('sess-1')).toMatchObject({ ticketId: 'ticket-2', created: true, appended: 1 });
    expect((session.contextSnapshot as Row).assistWorkLog).toMatchObject({ ticketId: 'ticket-2' });
  });
});

describe('turn-end status', () => {
  it('resolves after a turn whose actions all succeeded, reopens after a failure', async () => {
    setExecutions([exec('e1'), exec('e2')]);
    expect(await syncAssistWorkLog('sess-1', { settle: true })).toMatchObject({ status: 'resolved' });
    expect(h.changeStatus).toHaveBeenLastCalledWith('ticket-1', { status: 'resolved' }, expect.objectContaining({
      resolutionNote: expect.stringContaining('2 actions for Asha Rao'),
    }), expect.anything());

    // A turn that changed nothing leaves the status alone.
    expect(await syncAssistWorkLog('sess-1', { settle: true })).toMatchObject({ kind: 'synced', appended: 0 });
    expect(h.changeStatus).toHaveBeenCalledTimes(1);

    setExecutions([exec('e1'), exec('e2'), exec('e3', { status: 'failed', errorMessage: 'Access is denied' })]);
    expect(await syncAssistWorkLog('sess-1', { settle: true })).toMatchObject({ status: 'open' });
    expect(h.changeStatus).toHaveBeenLastCalledWith('ticket-1', { status: 'open' }, {}, expect.anything());
    expect(ticket!.status).toBe('open');
  });

  it('opens the ticket when an action was denied', async () => {
    setExecutions([exec('d1', { status: 'rejected', elevationStatus: 'denied', elevationDeniedByName: 'Jane Tech', denialReason: 'No shares' })]);
    expect(await syncAssistWorkLog('sess-1', { settle: true })).toMatchObject({ status: 'open' });
    expect(h.addComment.mock.calls[0]![1].content).toContain('Denied by Jane Tech. Reason: No shares');
  });

  it('resolution note lists only the turn that resolved it', async () => {
    setExecutions([exec('e1', { status: 'failed', errorMessage: 'Access is denied' })]);
    expect(await syncAssistWorkLog('sess-1', { settle: true })).toMatchObject({ status: 'open' });
    setExecutions([exec('e1', { status: 'failed', errorMessage: 'Access is denied' }), exec('e2', { toolInput: { action: 'mkdir', path: 'D:\\retry' } })]);
    expect(await syncAssistWorkLog('sess-1', { settle: true })).toMatchObject({ status: 'resolved' });
    const note = (h.changeStatus.mock.calls.at(-1)![2] as { resolutionNote: string }).resolutionNote;
    expect(note).toContain('1 action for Asha Rao in its last turn');
    expect(note.match(/^- /gm)).toHaveLength(1);
  });

  it('a refused status change keeps the notes and the ticket, and retries next settle', async () => {
    setExecutions([exec('e1')]);
    h.changeStatus.mockRejectedValueOnce(new Error('Ticket was modified concurrently'));
    const first = await syncAssistWorkLog('sess-1', { settle: true });
    expect(first).toMatchObject({ kind: 'synced', ticketId: 'ticket-1', created: true, appended: 1 });
    expect(first).not.toHaveProperty('status');
    expect(h.savepoints).toBe(1);
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect((session.contextSnapshot as Row).assistWorkLog).toMatchObject({ ticketId: 'ticket-1', settledCount: 0 });

    expect(await syncAssistWorkLog('sess-1', { settle: true })).toMatchObject({ status: 'resolved', appended: 0 });
    expect(h.createTicket).toHaveBeenCalledTimes(1);
  });

  it('starts a new ticket when the old one was moved to another organization', async () => {
    setExecutions([exec('e1')]);
    await syncAssistWorkLog('sess-1');
    ticket!.orgId = 'org-other';
    h.createTicket.mockResolvedValueOnce({ ok: true, ticketId: 'ticket-2', orgId: 'org-1', ticketNumber: 'T-2' });
    setExecutions([exec('e1'), exec('e2')]);
    expect(await syncAssistWorkLog('sess-1')).toMatchObject({ ticketId: 'ticket-2', created: true, appended: 1 });
    expect(h.addComment.mock.calls.at(-1)![0]).toBe('ticket-2');
  });

  it('keeps the one ticket when an org merge moves the computer and the ticket together', async () => {
    setExecutions([exec('e1')]);
    await syncAssistWorkLog('sess-1');
    ticket!.orgId = 'org-merged';
    h.rows.set(devices, [{ orgId: 'org-merged' }]);
    setExecutions([exec('e1'), exec('e2')]);
    expect(await syncAssistWorkLog('sess-1')).toMatchObject({ ticketId: 'ticket-1', created: false, appended: 1 });
    expect(h.createTicket).toHaveBeenCalledTimes(1);
  });

  it('scrubs a credential the person typed into the first message out of the ticket subject', async () => {
    session.title = 'my password is Hunter2xx, map the drive';
    setExecutions([exec('e1')]);
    await syncAssistWorkLog('sess-1');
    const summary = (h.createTicket.mock.calls[0]![1] as { summary: string }).summary;
    expect(summary).not.toContain('Hunter2xx');
    expect(summary).toContain('map the drive');
  });

  it('settle swallows and reports failures', async () => {
    setExecutions([exec('e1')]);
    h.addComment.mockRejectedValueOnce(new Error('db down'));
    await expect(settleAssistWorkLog('sess-1')).resolves.toBeUndefined();
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });
});
