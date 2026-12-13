/**
 * fork: the text of one Assist work-log note (an internal ticket comment).
 *
 * Pure. Everything that came from the person, the model or the device is
 * redacted and capped here: the tool input was redacted once when it was
 * stored, and is redacted again in case it is an older row.
 */
import { redactAiToolOutputText, redactPersistedToolInput } from '../aiToolOutput';
import { resolveActionForTool } from '../aiToolActionKey';
import { stripMcpPrefix } from '../mcpToolNames';

export const USER_REQUEST_MAX_CHARS = 500;
export const OUTPUT_MAX_CHARS = 1000;
export const PARAM_VALUE_MAX_CHARS = 300;
export const PARAMS_MAX_CHARS = 1500;

/** One logged execution, as sync.ts reads it. */
export interface WorkLogEntry {
  executionId: string;
  toolName: string;
  toolInput: unknown;
  toolOutput: unknown;
  /** Terminal ai_tool_executions status. */
  status: 'completed' | 'failed' | 'rejected';
  errorMessage: string | null;
  durationMs: number | null;
  createdAt: Date;
  completedAt: Date | null;
  /** The person's own words: their latest chat message before the call. */
  userRequest: string | null;
  /** ai_tool_executions.approved_by / approved_at (mirrored from PAM). */
  executionApproverName: string | null;
  executionApprovedAt: Date | null;
  /** The PAM elevation request for this call. */
  elevationStatus: string | null;
  elevationApproverName: string | null;
  elevationApprovedAt: Date | null;
  elevationDeniedByName: string | null;
  denialReason: string | null;
  /** elevation_requests.metadata.pam_rule_name, when a rule decided. */
  ruleName: string | null;
}

export type WorkLogOutcome = 'succeeded' | 'failed' | 'not_run';

export function entryOutcome(entry: Pick<WorkLogEntry, 'status'>): WorkLogOutcome {
  if (entry.status === 'completed') return 'succeeded';
  if (entry.status === 'failed') return 'failed';
  return 'not_run';
}

/**
 * Credentials typed into a command line or a chat message, which the shared
 * key-based redactors do not see (they catch `password=...` and keyed JSON).
 * The Assist share/user flows invite exactly these: `net user bob Pw1 /add`,
 * `-Password (ConvertTo-SecureString 'Pw1' -AsPlainText)`, `cmdkey /pass:Pw1`,
 * `net use Z: \\srv\share Pw1 /user:bob`, "my password is Pw1".
 */
const COMMAND_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // ConvertTo-SecureString 'x' / -String "x"
  [/(ConvertTo-SecureString\s+(?:-String\s+)?)(['"])[^'"]*\2/gi, '$1$2[REDACTED]$2'],
  // -Password x, --password x, -Pwd 'x', -Token x (a literal, not a ( or $ expression)
  [/((?:^|[\s;(])--?(?:password|passwd|pwd|pass|secret|token|apikey|api-key|accesskey|secretkey)(?:\s+|[=:]))(['"]?)(?![($])[^\s'"]+\2/gi, '$1$2[REDACTED]$2'],
  // /pass:x, /password:x, /pwd:x, /p:x (cmdkey and friends)
  [/((?:^|\s)\/(?:pass|password|pwd|p):)(\S+)/gi, '$1[REDACTED]'],
  // schtasks /rp x
  [/((?:^|\s)\/rp\s+)(?!\/)(\S+)/gi, '$1[REDACTED]'],
  // net user <name> <password> (not * or a /switch)
  [/(\bnet1?\s+user\s+(?:"[^"]+"|\S+)\s+)(?![/*])("[^"]*"|\S+)/gi, '$1[REDACTED]'],
  // net use [drive:] \\server\share <password>
  [/(\bnet1?\s+use\s+(?:\S+:\s+)?\\\\\S+\s+)(?![/*])("[^"]*"|\S+)/gi, '$1[REDACTED]'],
  // $password = 'x' / $secret="x" / $cred = 'x'
  [/(\$\w*(?:pass|pwd|secret|token|key|cred)\w*\s*=\s*)(['"])[^'"]*\2/gi, '$1$2[REDACTED]$2'],
  // "my password is x", "PIN: 1234", "the wifi key is x"
  [/(\b(?:password|passcode|passphrase|pin|pwd|key)\s*(?:is|was|:|=)\s*)(['"]?)[^\s'"]+\2/gi, '$1$2[REDACTED]$2'],
];

/** Every free-text value that goes on the ticket passes through here. */
export function scrubText(text: string): string {
  return COMMAND_SECRET_PATTERNS.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    redactAiToolOutputText(text),
  );
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatWhen(at: Date | null): string {
  if (!at) return 'at an unrecorded time';
  return `on ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** The person's request, secrets scrubbed and capped. */
export function formatUserRequest(text: string | null): string | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  return truncate(scrubText(trimmed), USER_REQUEST_MAX_CHARS);
}

/** Scrub and cap each string leaf: never the joined JSON, where a text match runs past its value. */
function capValues(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return truncate(scrubText(value), PARAM_VALUE_MAX_CHARS);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 4) return '[nested value omitted]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => capValues(v, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, capValues(v, depth + 1)]));
}

/** The tool parameters: deep-redacted, every value capped, the whole capped. */
export function formatToolInput(input: unknown): string {
  const redacted = capValues(redactPersistedToolInput(input ?? {}));
  return truncate(JSON.stringify(redacted) ?? '{}', PARAMS_MAX_CHARS);
}

function dropBinary(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object' || depth > 6) return value;
  if (Array.isArray(value)) return value.map((v) => dropBinary(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([k]) => !/base64/i.test(k))
      .map(([k, v]) => [k, dropBinary(v, depth + 1)]),
  );
}

/** The start of what the tool returned (stdout when it has one), redacted. */
export function formatToolOutput(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  let text: string;
  if (typeof output === 'string') {
    text = output;
  } else if (typeof output === 'object' && !Array.isArray(output) && typeof (output as Record<string, unknown>).stdout === 'string') {
    text = (output as Record<string, unknown>).stdout as string;
  } else {
    text = JSON.stringify(dropBinary(output)) ?? '';
  }
  text = text.trim();
  if (!text || text === '{}') return null;
  return truncate(scrubText(text), OUTPUT_MAX_CHARS);
}

/** Who let the action run, and when; or why it did not run. */
export function formatApproval(entry: WorkLogEntry): string {
  const approver = entry.elevationApproverName ?? entry.executionApproverName;
  const at = entry.elevationApprovedAt ?? entry.executionApprovedAt;
  if (entry.status === 'rejected') {
    if (entry.elevationStatus === 'denied') {
      const by = entry.elevationDeniedByName
        ? `by ${entry.elevationDeniedByName}`
        : entry.ruleName ? `by PAM rule "${entry.ruleName}"` : 'by organization policy';
      const reason = entry.denialReason ? ` Reason: ${truncate(scrubText(entry.denialReason), 300)}` : '';
      return `Denied ${by}.${reason}`;
    }
    if (entry.elevationStatus === 'withdrawn') return 'Declined by the person on the computer.';
    // The row's close-out message says why (a stop, a new message, the turn ended, a timeout).
    const why = entry.errorMessage ? truncate(scrubText(entry.errorMessage), 300) : null;
    if (entry.elevationStatus === 'approved' || entry.elevationStatus === 'auto_approved') {
      const by = approver ? ` by ${approver}` : entry.ruleName ? ` automatically by PAM rule "${entry.ruleName}"` : '';
      return `Approved${by} ${formatWhen(at)}, but it did not run: ${why ?? 'the chat had stopped waiting.'}`;
    }
    return why ? `Not approved: ${why}` : 'Not approved: timed out waiting for approval.';
  }
  if (approver) return `Approved by ${approver} ${formatWhen(at)}.`;
  if (entry.ruleName) return `Approved automatically by PAM rule "${entry.ruleName}" ${formatWhen(at)}.`;
  return `Approved ${formatWhen(at)} (approver not recorded).`;
}

function actionLabel(entry: Pick<WorkLogEntry, 'toolName' | 'toolInput'>): string {
  const bare = stripMcpPrefix(entry.toolName);
  const input = entry.toolInput && typeof entry.toolInput === 'object' ? entry.toolInput as Record<string, unknown> : {};
  const action = resolveActionForTool(bare, input);
  return action ? `${bare} (${action})` : bare;
}

function formatResult(entry: WorkLogEntry): string {
  const outcome = entryOutcome(entry);
  if (outcome === 'not_run') return 'Result: not run.';
  const took = entry.durationMs !== null ? ` in ${(entry.durationMs / 1000).toFixed(1)} s` : '';
  return outcome === 'succeeded' ? `Result: succeeded${took}.` : `Result: failed${took}.`;
}

const OUTCOME_WORD: Record<WorkLogOutcome, string> = { succeeded: 'succeeded', failed: 'failed', not_run: 'not run' };

/** One internal note for one executed (or refused) Assist action. */
export function formatWorkLogNote(entry: WorkLogEntry, requesterName: string): string {
  const request = formatUserRequest(entry.userRequest);
  const lines = [
    `Assist action: ${actionLabel(entry)}, ${OUTCOME_WORD[entryOutcome(entry)]}`,
    request ? `${requesterName} asked: "${request}"` : `${requesterName}'s request was not recorded.`,
    `Tool: ${stripMcpPrefix(entry.toolName)}`,
    `Parameters: ${formatToolInput(entry.toolInput)}`,
    `Approval: ${formatApproval(entry)}`,
    formatResult(entry),
  ];
  if (entry.status === 'failed' && entry.errorMessage) {
    lines.push(`Error: ${truncate(scrubText(entry.errorMessage), OUTPUT_MAX_CHARS)}`);
  } else if (entry.status === 'completed') {
    const output = formatToolOutput(entry.toolOutput);
    if (output) lines.push(`Output: ${output}`);
  }
  lines.push(`Ran ${formatWhen(entry.completedAt ?? entry.createdAt)}. Execution id: ${entry.executionId}`);
  return lines.join('\n');
}

/** The note a resolve needs: what the turn that resolved it did, one line per action. */
export function formatResolutionNote(labels: readonly string[], requesterName: string): string {
  const shown = labels.slice(0, 20);
  return [
    `HelpPoint Assist completed ${labels.length} action${labels.length === 1 ? '' : 's'} for ${requesterName} in its last turn, all successfully:`,
    ...shown.map((l) => `- ${l}`),
    ...(labels.length > shown.length ? [`- and ${labels.length - shown.length} more`] : []),
    'Every action of this session, including any that failed or did not run, is in the internal notes on this ticket.',
  ].join('\n');
}

export { actionLabel as workLogActionLabel };
