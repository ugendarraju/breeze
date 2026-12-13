/**
 * AI tools: create_network_share / remove_network_share (Windows SMB shares).
 *
 * Both are Tier 3: a technician approves every call (chat approval card, or
 * PAM on the Privileged Access page for a Breeze Assist session). They send a
 * FIXED PowerShell script as a `script` command run as SYSTEM, with every
 * value passed as a script parameter (networkShare/networkShareScript.ts), so
 * no agent release is needed and no input is ever spliced into script text.
 *
 * Self-managed DB context: the device can take up to a minute, which must not
 * hold the per-call transaction open (#7918). The device precheck runs in one
 * short caller-scoped phase, the wait outside it.
 */
import type { AuthContext } from '../middleware/auth';
import type { AiTool, AiToolTier } from './aiTools';
import { verifyDeviceAccess } from './aiTools';
import { aiExecuteCommand } from './aiDispatch';
import { inToolDbPhase } from './aiToolDbContext';
import type { devices } from '../db/schema';
import {
  CREATE_SHARE_SCRIPT,
  REMOVE_SHARE_SCRIPT,
  SHARE_REASON_MESSAGES,
  createShareInputRefusal,
  createShareParameters,
  describeSharePermissions,
  parseShareScriptResult,
  removeShareParameters,
  resolveSharePermissions,
  shareNameRefusal,
  shareRiskStatement,
  type NtfsMode,
  type ShareScriptResult,
} from './networkShare/networkShareScript';

const SCRIPT_TIMEOUT_SECONDS = 60;
const WAIT_TIMEOUT_MS = 90_000;

type DeviceRow = typeof devices.$inferSelect;

/** Device access (online) and the Windows check, in one short DB phase. */
function sharePrecheck(deviceId: string, auth: AuthContext): Promise<{ refusal: string } | { device: DeviceRow }> {
  return inToolDbPhase(auth, async () => {
    const access = await verifyDeviceAccess(deviceId, auth, true);
    if ('error' in access) return { refusal: JSON.stringify({ error: access.error }) };
    if (access.device.osType !== 'windows') {
      return { refusal: JSON.stringify({ error: 'Network shares can only be managed on Windows computers' }) };
    }
    return { device: access.device };
  });
}

/** The script command payload: a fixed script, its string parameters, run as SYSTEM. */
function scriptPayload(content: string, parameters: Record<string, string>) {
  return { language: 'powershell', runAs: 'system', content, parameters, timeoutSeconds: SCRIPT_TIMEOUT_SECONDS };
}

/**
 * A Breeze Assist session passes no requester: its `auth.user.id` is the
 * device id, not a person, and a `script` command's created_by must name a
 * real user or nobody (resolveCommandCreatedBy).
 */
function requester(auth: AuthContext): { userId?: string } {
  return auth.helperDeviceId ? {} : { userId: auth.user.id };
}

/** The tool's failure envelope: a Breeze message, plus device text (fenced in chat) when there is any. */
function failure(parsed: ShareScriptResult | null, fallback: string, deviceError?: string): string {
  const reason = parsed?.reason ?? 'unknown';
  const message = parsed ? SHARE_REASON_MESSAGES[reason] ?? SHARE_REASON_MESSAGES.unknown! : fallback;
  const detail = parsed?.detail ?? deviceError;
  return JSON.stringify({
    success: false,
    error: message,
    ...(parsed ? { reason } : {}),
    ...(detail ? { deviceError: detail.slice(0, 500) } : {}),
  });
}

export function registerNetworkShareTools(aiTools: Map<string, AiTool>): void {
  aiTools.set('create_network_share', {
    tier: 3 as AiToolTier,
    domain: 'devices',
    searchHint: 'share a folder on the network, SMB file share, shared folder permissions on a Windows computer',
    deviceArgs: ['deviceId'],
    selfManagedDbContext: true,
    validateBeforeFiling: (input) => {
      const refusal = createShareInputRefusal(input);
      return refusal ? { ok: false, error: refusal } : { ok: true };
    },
    definition: {
      name: 'create_network_share',
      description:
        'Share an existing local folder on the network (Windows SMB). Default: Everyone read-only. '
        + 'Change/full for Everyone/Authenticated Users/Users needs broadWriteAcknowledged after the person accepts the risk. '
        + 'NTFS rights still apply unless ntfs=match_share. Needs approval.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          path: { type: 'string', description: 'Existing local folder, e.g. D:\\test. Not a drive root, Windows, program or profile folder.' },
          shareName: { type: 'string', description: 'Share name, 2-80 letters/digits/space . _ -; no $ names' },
          description: { type: 'string', description: 'Optional share comment (max 256 characters)' },
          permissions: {
            type: 'array',
            description: 'Share permissions. Omit for Everyone: read. principal: Everyone, Authenticated Users, Users, Administrators, DOMAIN\\name or .\\localname',
            items: {
              type: 'object',
              properties: {
                principal: { type: 'string' },
                access: { type: 'string', enum: ['read', 'change', 'full'] },
              },
              required: ['principal', 'access'],
            },
          },
          ntfs: {
            type: 'string',
            enum: ['unchanged', 'match_share'],
            description: 'unchanged (default) leaves folder NTFS rights alone; match_share also grants the same NTFS rights. Only when the person asked for it.',
          },
          broadWriteAcknowledged: {
            type: 'boolean',
            description: 'Set true only after the person confirmed that Everyone/Users may change or delete these files.',
          },
        },
        required: ['deviceId', 'path', 'shareName'],
      },
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const refusal = createShareInputRefusal(input);
      if (refusal) return JSON.stringify({ error: refusal });
      const resolved = resolveSharePermissions(input);
      if (!resolved.ok) return JSON.stringify({ error: resolved.error });

      const access = await sharePrecheck(deviceId, auth);
      if ('refusal' in access) return access.refusal;

      const shareName = input.shareName as string;
      const path = input.path as string;
      const ntfs = (input.ntfs as NtfsMode | undefined) ?? 'unchanged';
      const parameters = createShareParameters(
        { path, shareName, description: input.description as string | undefined, ntfs },
        resolved.entries,
      );
      const result = await aiExecuteCommand(auth, 'create_network_share', deviceId, 'script', scriptPayload(CREATE_SHARE_SCRIPT, parameters), {
        ...requester(auth),
        timeoutMs: WAIT_TIMEOUT_MS,
      });

      const parsed = parseShareScriptResult(result.stdout);
      if (!parsed || !parsed.ok || result.status !== 'completed') {
        return failure(parsed, 'The share could not be created: the device did not report a result.', result.error ?? result.stderr);
      }

      const warnings: string[] = [];
      const risk = shareRiskStatement(resolved.entries);
      if (risk) warnings.push(risk);
      if (ntfs === 'unchanged') {
        warnings.push("The folder's own NTFS permissions still apply, so some people may be able to see the share but not open or change files.");
      } else if (parsed.ntfs === 'failed') {
        warnings.push("The share was created, but the folder's NTFS permissions could not be changed.");
      }
      if (parsed.otherShares.length > 0) {
        warnings.push('This folder is also shared under other names (see otherShares).');
      }

      return JSON.stringify({
        success: true,
        shareName,
        path,
        uncPath: `\\\\${access.device.hostname}\\${shareName}`,
        permissions: describeSharePermissions(resolved.entries),
        defaultedToReadOnly: resolved.defaulted,
        ntfs: parsed.ntfs ?? 'unchanged',
        ...(parsed.otherShares.length > 0 ? { otherShares: parsed.otherShares } : {}),
        warning: warnings.join(' '),
      });
    },
  });

  aiTools.set('remove_network_share', {
    tier: 3 as AiToolTier,
    domain: 'devices',
    searchHint: 'stop sharing a folder, remove SMB file share on a Windows computer',
    deviceArgs: ['deviceId'],
    selfManagedDbContext: true,
    validateBeforeFiling: (input) => {
      const refusal = shareNameRefusal(input.shareName);
      return refusal ? { ok: false, error: refusal } : { ok: true };
    },
    definition: {
      name: 'remove_network_share',
      description:
        "Stop sharing a folder (remove a Windows SMB share by name). The folder and its files are not touched. Windows' own shares cannot be removed. Needs approval.",
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          shareName: { type: 'string', description: 'Name of the share to remove' },
        },
        required: ['deviceId', 'shareName'],
      },
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const shareName = input.shareName as string;
      const refusal = shareNameRefusal(shareName);
      if (refusal) return JSON.stringify({ error: refusal });

      const access = await sharePrecheck(deviceId, auth);
      if ('refusal' in access) return access.refusal;

      const result = await aiExecuteCommand(auth, 'remove_network_share', deviceId, 'script', scriptPayload(REMOVE_SHARE_SCRIPT, removeShareParameters({ shareName })), {
        ...requester(auth),
        timeoutMs: WAIT_TIMEOUT_MS,
      });
      const parsed = parseShareScriptResult(result.stdout);
      if (!parsed || !parsed.ok || result.status !== 'completed') {
        return failure(parsed, 'The share could not be removed: the device did not report a result.', result.error ?? result.stderr);
      }
      return JSON.stringify({
        success: true,
        shareName,
        uncPath: `\\\\${access.device.hostname}\\${shareName}`,
        note: 'The folder and its files were not changed.',
      });
    },
  });
}
