import { describe, expect, it } from 'vitest';
import {
  OUTPUT_MAX_CHARS,
  PARAMS_MAX_CHARS,
  USER_REQUEST_MAX_CHARS,
  entryOutcome,
  formatApproval,
  formatResolutionNote,
  formatToolInput,
  formatToolOutput,
  formatUserRequest,
  formatWorkLogNote,
  type WorkLogEntry,
} from './format';

const AT = new Date('2026-12-13T10:02:30Z');

function entry(over: Partial<WorkLogEntry> = {}): WorkLogEntry {
  return {
    executionId: 'exec-1',
    toolName: 'mcp__breeze__file_operations',
    toolInput: { action: 'mkdir', path: 'D:\\test' },
    toolOutput: { success: true },
    status: 'completed',
    errorMessage: null,
    durationMs: 1200,
    createdAt: AT,
    completedAt: AT,
    userRequest: 'Please create a folder D:\\test and share it',
    executionApproverName: null,
    executionApprovedAt: null,
    elevationStatus: 'approved',
    elevationApproverName: 'Jane Tech',
    elevationApprovedAt: AT,
    elevationDeniedByName: null,
    denialReason: null,
    ruleName: null,
    ...over,
  };
}

describe('redaction and caps', () => {
  it('redacts password keys and inline secrets in the parameters', () => {
    const text = formatToolInput({ action: 'write', password: 'hunter2-secret', content: 'token=abcdef1234567890abcdef' });
    expect(text).not.toContain('hunter2-secret');
    expect(text).not.toContain('abcdef1234567890abcdef');
    expect(text).toContain('"action":"write"');
  });

  it('keeps every parameter after a redacted one', () => {
    const text = formatToolInput({ command: 'password=Hunter2xx', path: 'D:\\test', name: 'test' });
    expect(text).not.toContain('Hunter2xx');
    expect(text).toContain('"path":"D:\\\\test"');
    expect(text).toContain('"name":"test"');
    expect(() => JSON.parse(text)).not.toThrow();
  });

  it.each([
    ['net user bob Secret123! /add', 'Secret123!'],
    ["New-LocalUser -Name bob -Password (ConvertTo-SecureString 'Hunter2xx' -AsPlainText -Force)", 'Hunter2xx'],
    ['ConvertTo-SecureString -String "Hunter2xx" -AsPlainText -Force', 'Hunter2xx'],
    ['cmdkey /add:srv /user:bob /pass:Hunter2xx', 'Hunter2xx'],
    ['net use Z: \\\\srv\\share Hunter2xx /user:bob', 'Hunter2xx'],
    ["$cred = 'Hunter2xx'; Do-Thing", 'Hunter2xx'],
    ["$password = 'Hunter2xx'", 'Hunter2xx'],
    ['Set-Thing -Password Hunter2xx -Name x', 'Hunter2xx'],
    ['tool --password Hunter2xx --user bob', 'Hunter2xx'],
    ['schtasks /create /tn x /ru bob /rp Hunter2xx', 'Hunter2xx'],
  ])('scrubs the credential in %s', (command, secret) => {
    const text = formatToolInput({ commandType: 'script', script: command });
    expect(text).not.toContain(secret);
    expect(text).toContain('[REDACTED]');
  });

  it('leaves the D:\\test share command readable', () => {
    const text = formatToolInput({ script: "New-SmbShare -Name test -Path 'D:\\test' -FullAccess 'Everyone'" });
    expect(text).toContain('New-SmbShare -Name test -Path');
    expect(text).not.toContain('[REDACTED]');
  });

  it('scrubs credentials the person typed in chat', () => {
    const text = formatUserRequest('my password is Hunter2xx and the wifi key: abcd1234, please map the drive')!;
    expect(text).not.toContain('Hunter2xx');
    expect(text).not.toContain('abcd1234');
    expect(text).toContain('please map the drive');
  });

  it('caps each parameter value and the whole parameter text', () => {
    const one = formatToolInput({ script: 'x'.repeat(5000) });
    expect(one.length).toBeLessThan(400);
    const many = formatToolInput(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'y'.repeat(250)])));
    expect(many.length).toBeLessThanOrEqual(PARAMS_MAX_CHARS);
  });

  it('truncates and scrubs the person\'s request', () => {
    expect(formatUserRequest('a'.repeat(2000))!.length).toBeLessThanOrEqual(USER_REQUEST_MAX_CHARS);
    expect(formatUserRequest('my password=SuperSecret99 please')).not.toContain('SuperSecret99');
    expect(formatUserRequest('   ')).toBeNull();
  });

  it('drops base64 image data and caps the output', () => {
    const out = formatToolOutput({ ok: true, imageBase64: 'iVBORw0KGgo'.repeat(100), nested: { screenshotBase64: 'AAAA' } });
    expect(out).not.toContain('iVBORw0KGgo');
    expect(out).not.toContain('AAAA');
    expect(formatToolOutput({ stdout: 'z'.repeat(5000) })!.length).toBeLessThanOrEqual(OUTPUT_MAX_CHARS);
    expect(formatToolOutput({ stdout: 'Name  Path\ntest  D:\\test' })).toBe('Name  Path\ntest  D:\\test');
  });
});

describe('formatApproval', () => {
  it('names the technician who approved, and when', () => {
    expect(formatApproval(entry())).toBe('Approved by Jane Tech on 2026-12-13 10:02 UTC.');
  });

  it('falls back to the execution row approver', () => {
    expect(formatApproval(entry({ elevationApproverName: null, executionApproverName: 'Raj Admin', elevationApprovedAt: null, executionApprovedAt: AT })))
      .toBe('Approved by Raj Admin on 2026-12-13 10:02 UTC.');
  });

  it('names the PAM rule that auto-approved', () => {
    expect(formatApproval(entry({ elevationStatus: 'auto_approved', elevationApproverName: null, ruleName: 'Allow folders' })))
      .toBe('Approved automatically by PAM rule "Allow folders" on 2026-12-13 10:02 UTC.');
  });

  it('says who denied it and why', () => {
    expect(formatApproval(entry({ status: 'rejected', elevationStatus: 'denied', elevationApproverName: null, elevationDeniedByName: 'Jane Tech', denialReason: 'Not on this PC' })))
      .toBe('Denied by Jane Tech. Reason: Not on this PC');
    expect(formatApproval(entry({ status: 'rejected', elevationStatus: 'denied', elevationApproverName: null, ruleName: 'Block shares' })))
      .toBe('Denied by PAM rule "Block shares".');
  });

  it('reports a timeout when nobody decided in time', () => {
    expect(formatApproval(entry({ status: 'rejected', elevationStatus: 'pending', elevationApproverName: null })))
      .toBe('Not approved: timed out waiting for approval.');
    expect(formatApproval(entry({ status: 'rejected', elevationStatus: 'expired', elevationApproverName: null })))
      .toBe('Not approved: timed out waiting for approval.');
  });

  it('gives the close-out reason when the chat stopped waiting', () => {
    expect(formatApproval(entry({ status: 'rejected', elevationStatus: 'pending', elevationApproverName: null, errorMessage: 'The chat was stopped' })))
      .toBe('Not approved: The chat was stopped');
  });

  it('does not call an approved-but-stopped action a timeout', () => {
    expect(formatApproval(entry({ status: 'rejected', elevationStatus: 'approved', errorMessage: 'Approved, but the turn stopped before it ran' })))
      .toBe('Approved by Jane Tech on 2026-12-13 10:02 UTC, but it did not run: Approved, but the turn stopped before it ran');
    expect(formatApproval(entry({ status: 'rejected', elevationStatus: 'auto_approved', elevationApproverName: null, ruleName: 'Allow folders' })))
      .toBe('Approved automatically by PAM rule "Allow folders" on 2026-12-13 10:02 UTC, but it did not run: the chat had stopped waiting.');
  });
});

describe('formatWorkLogNote', () => {
  it('records the request, tool, parameters, approval and result', () => {
    const note = formatWorkLogNote(entry(), 'Asha Rao');
    expect(note).toContain('Assist action: file_operations (mkdir), succeeded');
    expect(note).toContain('Asha Rao asked: "Please create a folder D:\\test and share it"');
    expect(note).toContain('Tool: file_operations');
    expect(note).toContain('Parameters: {"action":"mkdir","path":"D:\\\\test"}');
    expect(note).toContain('Approval: Approved by Jane Tech');
    expect(note).toContain('Result: succeeded in 1.2 s.');
    expect(note).toContain('Execution id: exec-1');
  });

  it('shows the error of a failed action and "not run" for a refused one', () => {
    const failed = formatWorkLogNote(entry({ status: 'failed', errorMessage: 'Access is denied' }), 'Asha');
    expect(failed).toContain('Result: failed');
    expect(failed).toContain('Error: Access is denied');
    const refused = formatWorkLogNote(entry({ status: 'rejected', elevationStatus: 'pending' }), 'Asha');
    expect(refused).toContain('Result: not run.');
    expect(entryOutcome({ status: 'rejected' })).toBe('not_run');
  });

  it('builds a resolution note listing the turn\'s actions', () => {
    const note = formatResolutionNote(['file_operations (mkdir)', 'execute_command (script)'], 'Asha');
    expect(note).toContain('2 actions for Asha in its last turn');
    expect(note).toContain('- execute_command (script)');
  });
});
