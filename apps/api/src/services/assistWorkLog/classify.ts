/**
 * fork: which Breeze Assist tool calls go on the work-log ticket.
 *
 * Only calls that change the computer are logged. Rows reach this check after
 * sync.ts has kept only executions with a PAM elevation (every helper call at
 * Tier 2 or above, see decideHelperToolAction), so Tier-1 tools such as
 * create_support_ticket never get here; the basic-level list below says the
 * same thing for callers that classify without that join.
 */
import { resolveActionForTool } from '../aiToolActionKey';
import { TIER1_READ_ACTIONS, TIER2_READONLY_ACTIONS, TIER2_READONLY_TOOLS } from '../aiGuardrails';
import { getHelperAllowedTools } from '../helperToolFilter';
import { stripMcpPrefix } from '../mcpToolNames';

/**
 * Reads that sit above Tier 2 because of what they can expose, not because
 * they change anything (the privileged-read rule in aiGuardrails.ts).
 */
const PRIVILEGED_READ_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  file_operations: ['read', 'list'],
  execute_command: ['file_read', 'file_list', 'list_services', 'list_processes', 'event_logs_query', 'event_logs_list'],
  computer_control: ['screenshot'],
};

const BASIC_LEVEL_TOOLS: ReadonlySet<string> = new Set(getHelperAllowedTools('basic'));

/** True when an Assist tool call changed (or tried to change) the computer. */
export function isAssistWorkLogAction(toolName: string, input: unknown): boolean {
  const bare = stripMcpPrefix(toolName);
  if (BASIC_LEVEL_TOOLS.has(bare)) return false;
  if (TIER2_READONLY_TOOLS.has(bare)) return false;
  const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const action = resolveActionForTool(bare, record);
  if (action === undefined) return true;
  return !(
    PRIVILEGED_READ_ACTIONS[bare]?.includes(action)
    || TIER2_READONLY_ACTIONS[bare]?.includes(action)
    || TIER1_READ_ACTIONS[bare]?.includes(action)
  );
}
