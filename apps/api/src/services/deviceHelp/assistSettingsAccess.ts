// fork: let Breeze Assist read its own tray settings on Windows.
//
// The agent writes each signed-in user's tray settings to
// C:\ProgramData\Breeze\sessions\<Windows session id>\helper_config.yaml, but
// on Windows it leaves that folder readable only by SYSTEM and Administrators
// (agent/internal/helper/migrate_windows.go prepareSessionDir is a no-op). Breeze
// Assist runs as the signed-in user, so it could not read the file and fell back
// to its defaults: "Open Breeze Portal" opened the dashboard login instead of the
// device's Get help form, and policy-hidden items still showed. Until the agent
// does it itself, a system script gives each session's own user read access to
// its own session folder, and every partner gets an automation that runs it on
// its Windows devices every two hours (new users and new computers get it soon).
import { and, eq, isNull, inArray, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { automations, partners, scripts } from '../../db/schema';
import { getRedis } from '../redis';
import type { SystemLibraryScriptDefinition } from '../systemScriptLibrary';

export const ASSIST_SETTINGS_ACCESS_SCRIPT_NAME = 'Breeze Assist Settings Access (Windows)';
export const ASSIST_SETTINGS_ACCESS_AUTOMATION_NAME = 'Breeze Assist settings access (Windows)';
const PROVISIONED_SET_KEY = 'fork:assist-settings-access:provisioned-partners';
const RECONCILE_INTERVAL_MS = 60 * 60 * 1000;

const CONTENT = `# Breeze Assist settings access (Windows) - Breeze fork.
# Gives each signed-in user read access to their own Breeze Assist settings
# folder (C:\\ProgramData\\Breeze\\sessions\\<session id>), so the tray uses the
# settings Breeze sends (e.g. its support ticket item opens the Get help form).
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:ProgramData 'Breeze\\sessions'
if (-not (Test-Path -LiteralPath $root)) { Write-Output 'No Breeze Assist sessions on this computer.'; exit 0 }
$owners = @{}
Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | ForEach-Object {
  $o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner
  if ($o.ReturnValue -eq 0 -and $o.User) { $owners[[string]$_.SessionId] = "$($o.Domain)\\$($o.User)" }
}
$rx = [System.Security.AccessControl.FileSystemRights]::ReadAndExecute
$failed = $false
foreach ($dir in Get-ChildItem -LiteralPath $root -Directory) {
  $user = $owners[$dir.Name]
  if (-not $user) { Write-Output "Session $($dir.Name): nobody signed in, skipped."; continue }
  $has = (Get-Acl -LiteralPath $dir.FullName).Access | Where-Object {
    $_.IdentityReference.Value -ieq $user -and ($_.FileSystemRights -band $rx) -eq $rx
  }
  if ($has) { Write-Output "Session $($dir.Name): $user already has access."; continue }
  & icacls.exe $dir.FullName /grant "\${user}:(OI)(CI)RX" | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Output "Session $($dir.Name): could not give $user access (icacls exit $LASTEXITCODE)."; $failed = $true; continue }
  Write-Output "Session $($dir.Name): gave $user read access."
}
if ($failed) { exit 1 }
`;

export const ASSIST_SETTINGS_ACCESS_SCRIPT: SystemLibraryScriptDefinition = {
  name: ASSIST_SETTINGS_ACCESS_SCRIPT_NAME,
  description:
    'Lets each signed-in user read their own Breeze Assist tray settings, so the tray opens the Get help form and follows the Breeze Assist settings.',
  category: 'Maintenance',
  osTypes: ['windows'],
  language: 'powershell',
  content: CONTENT,
  timeoutSeconds: 60,
  runAs: 'system',
};

export function assistSettingsAccessAutomationValues(partnerId: string, scriptId: string) {
  return {
    partnerId,
    orgId: null,
    name: ASSIST_SETTINGS_ACCESS_AUTOMATION_NAME,
    description:
      'Every two hours on Windows devices: lets the signed-in user read their own Breeze Assist tray settings (needed for the tray\'s support ticket item).',
    enabled: true,
    trigger: { type: 'schedule', cron: '15 */2 * * *', timezone: 'UTC' },
    conditions: {
      type: 'filter',
      filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
    },
    // An offline computer has nobody signed in to fix; the next run covers it.
    actions: [{ type: 'run_script', scriptId, runAs: 'system', whenOffline: 'skip' }],
  };
}

/** Each partner is provisioned once (Redis set), so a deleted automation stays deleted. */
export async function provisionAssistSettingsAccess(): Promise<number> {
  const redis = getRedis();
  if (!redis) return 0;
  const done = new Set(await redis.smembers(PROVISIONED_SET_KEY));
  const { scriptId, live } = await withSystemDbAccessContext(async () => {
    const [script] = await db
      .select({ id: scripts.id })
      .from(scripts)
      .where(and(eq(scripts.name, ASSIST_SETTINGS_ACCESS_SCRIPT_NAME), eq(scripts.isSystem, true), isNull(scripts.deletedAt)))
      .limit(1);
    const live = await db
      .select({ id: partners.id })
      .from(partners)
      .where(and(isNull(partners.deletedAt), inArray(partners.status, ['pending', 'active'])));
    return { scriptId: script?.id, live };
  });
  if (!scriptId) return 0; // system library not ensured yet; the next tick retries

  let created = 0;
  // One transaction per partner (the export lock order forbids a partner lock
  // after the organization locks a partner-wide automation insert takes).
  for (const { id: partnerId } of live) {
    if (done.has(partnerId)) continue;
    const provisioned = await withSystemDbAccessContext(() => db.transaction(async (tx) => {
      const lockRows = (await tx.execute(
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${`fork:assist-settings-access:${partnerId}`})) AS locked`,
      )) as unknown as Array<{ locked: boolean }>;
      if (!lockRows[0]?.locked) return false; // another API replica has this partner
      const [existing] = await tx
        .select({ id: automations.id })
        .from(automations)
        .where(and(eq(automations.partnerId, partnerId), isNull(automations.orgId), eq(automations.name, ASSIST_SETTINGS_ACCESS_AUTOMATION_NAME)))
        .limit(1);
      if (!existing) {
        await tx.insert(automations).values(assistSettingsAccessAutomationValues(partnerId, scriptId));
        created += 1;
      }
      return true;
    }));
    if (provisioned) await redis.sadd(PROVISIONED_SET_KEY, partnerId);
  }
  return created;
}

async function reconcileOnce(): Promise<void> {
  try {
    const created = await provisionAssistSettingsAccess();
    if (created > 0) console.log(`[assist-settings-access] provisioned ${created} automation(s)`);
  } catch (err) {
    console.error('[assist-settings-access] provisioning failed (non-fatal):', err instanceof Error ? err.message : err);
  }
}

/** Call once at API boot, after the system script library is ensured. */
export function startAssistSettingsAccessProvisioning(): void {
  void reconcileOnce();
  setInterval(() => void reconcileOnce(), RECONCILE_INTERVAL_MS).unref();
}
