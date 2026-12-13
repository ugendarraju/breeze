/**
 * Network share tools (create_network_share / remove_network_share): the
 * fixed device scripts, the input rules and the permission defaults.
 *
 * Everything here is pure, so the schema, the approval card, the pre-filing
 * check and the handler all apply ONE copy of each rule.
 *
 * The device scripts never change with the input. Every value reaches the
 * device as a script parameter, which the agent passes as a
 * `BREEZE_PARAM_*` environment variable (agent/internal/executor buildEnvironment),
 * never spliced into the script text. The scripts check every value again on
 * the device before they use it, and read the permission list with
 * ConvertFrom-Json.
 */
import { aiPathRefusal } from '../aiPathRestriction';
import { candidateForms, normalizePath, UNRESOLVED_FORM } from '../devicePathForms';

export const SHARE_ACCESS_LEVELS = ['read', 'change', 'full'] as const;
export type ShareAccess = (typeof SHARE_ACCESS_LEVELS)[number];
export const NTFS_MODES = ['unchanged', 'match_share'] as const;
export type NtfsMode = (typeof NTFS_MODES)[number];

/** 1–80 characters, starts with a letter or digit; `$` (hidden and admin shares) can never match. */
export const SHARE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/;
/** `DOMAIN\name` or `.\name` (a local account). Bare names are refused so the device never guesses the domain. */
export const PRINCIPAL_PATTERN = /^[A-Za-z0-9._-]{1,15}\\[A-Za-z0-9._ -]{1,64}$/;
export const SHARE_DESCRIPTION_MAX = 256;
export const MAX_SHARE_PERMISSIONS = 10;

/**
 * Names Windows or a domain controller uses for its own shares. `$` names
 * are already outside SHARE_NAME_PATTERN; they are listed so the refusal
 * reads as "reserved" rather than "invalid".
 */
const RESERVED_SHARE_NAMES = new Set(['admin$', 'ipc$', 'c$', 'print$', 'netlogon', 'sysvol']);

/**
 * Well-known principals, sent to the device as SIDs so a non-English Windows
 * (where Everyone is "Jeder", "Tout le monde", …) resolves them too.
 */
const WELL_KNOWN_PRINCIPALS: Readonly<Record<string, { sid: string; label: string }>> = {
  everyone: { sid: 'S-1-1-0', label: 'Everyone' },
  'authenticated users': { sid: 'S-1-5-11', label: 'Authenticated Users' },
  users: { sid: 'S-1-5-32-545', label: 'Users' },
  administrators: { sid: 'S-1-5-32-544', label: 'Administrators' },
};

/** Principals that cover (nearly) everyone who can reach the computer. */
const BROAD_PRINCIPAL_SIDS = new Set(['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545']);

/**
 * The account part of a DOMAIN\name principal that names a broad group by
 * another spelling (BUILTIN\Users, BUILTIN\Guests, CONTOSO\Domain Users, ...).
 * Without this, `BUILTIN\Users: full` would skip the acknowledgement, the
 * four-eyes approval and the risk line. The device also checks by SID, which
 * catches localized names this list cannot (CREATE_SHARE_SCRIPT).
 */
const BROAD_ACCOUNT_NAMES = new Set([
  'everyone', 'users', 'authenticated users', 'guests', 'domain users', 'domain guests',
  'anonymous logon', 'interactive', 'network',
]);

export function shareNameRefusal(name: unknown): string | null {
  if (typeof name !== 'string' || name.length === 0) return 'shareName is required';
  if (RESERVED_SHARE_NAMES.has(name.toLowerCase()) || name.length === 1) {
    return `"${name}" is reserved for Windows' own shares; choose another share name`;
  }
  if (!SHARE_NAME_PATTERN.test(name) || /[. ]$/.test(name)) {
    return 'shareName must be 2-80 letters, digits, spaces, dots, dashes or underscores, start with a letter or digit, and not end with a dot or space';
  }
  return null;
}

export function shareDescriptionRefusal(description: unknown): string | null {
  if (description === undefined) return null;
  if (typeof description !== 'string') return 'description must be text';
  if (description.length > SHARE_DESCRIPTION_MAX) return `description is limited to ${SHARE_DESCRIPTION_MAX} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(description)) return 'description must not contain control characters';
  return null;
}

/** System locations, any drive (candidateForms maps every drive onto the `c:` rules). */
const SHARE_DENY_PREFIXES = ['c:/windows', 'c:/windows.old', 'c:/program files', 'c:/program files (x86)', 'c:/programdata'];
const SHARE_DENY_SEGMENTS = new Set(['$recycle.bin', 'system volume information']);

/**
 * Why `path` may not be shared, or null. Runs the default AI path restriction
 * first, then the share-only rules: a drive root, the Windows and program
 * folders, the profiles folder and any profile root, the recycle bin and
 * System Volume Information.
 */
export function sharePathRefusal(path: unknown): string | null {
  if (typeof path !== 'string' || !/^[A-Za-z]:\\/.test(path)) {
    return 'path must be a local folder such as D:\\Shared (no network or \\\\?\\ paths)';
  }
  const floor = aiPathRefusal(path);
  if (floor) return floor;
  const forms = candidateForms(normalizePath(path)).map((form) => form.replace(/\/+$/, ''));
  for (const form of forms) {
    if (form === UNRESOLVED_FORM) return 'This folder cannot be shared: its location could not be resolved';
    if (/^[a-z]:$/.test(form)) return 'Sharing the root of a drive is not allowed; share a folder on it instead';
    if (SHARE_DENY_PREFIXES.some((prefix) => form === prefix || form.startsWith(prefix + '/'))) {
      return 'Windows and program folders cannot be shared';
    }
    if (form === 'c:/users' || /^c:\/users\/[^/]+$/.test(form)) {
      return 'The profiles folder and user profile folders cannot be shared; share a folder inside one instead';
    }
    if (form.split('/').some((segment) => SHARE_DENY_SEGMENTS.has(segment))) {
      return 'System folders such as the recycle bin cannot be shared';
    }
  }
  return null;
}

export interface SharePermissionInput {
  principal: string;
  access: ShareAccess;
}

export interface ResolvedSharePermission {
  /** What the person and approver read ("Everyone", "CONTOSO\finance"). */
  label: string;
  /** What the device receives: a SID for a well-known principal, else DOMAIN\name. */
  deviceValue: string;
  access: ShareAccess;
  /** Everyone, Authenticated Users or Users. */
  broad: boolean;
}

export type ResolvedSharePermissions =
  | { ok: true; entries: ResolvedSharePermission[]; broadWrite: boolean; defaulted: boolean }
  | { ok: false; error: string };

const BROAD_WRITE_REFUSAL =
  'Giving Everyone, Authenticated Users or Users change or full access lets anyone who can reach this computer on the network change or delete these files. '
  + 'Explain that risk to the person in plain words and ask them to confirm. Only after they confirm, call again with broadWriteAcknowledged: true. '
  + 'Otherwise use read access, or name specific people or groups.';

/**
 * The share permissions a call grants. No list means Everyone=Read. Change or
 * full for a broad principal is refused unless the person acknowledged it.
 */
export function resolveSharePermissions(input: {
  permissions?: unknown;
  broadWriteAcknowledged?: unknown;
}): ResolvedSharePermissions {
  const raw = input.permissions;
  if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) {
    return {
      ok: true,
      entries: [{ label: 'Everyone', deviceValue: 'S-1-1-0', access: 'read', broad: true }],
      broadWrite: false,
      defaulted: true,
    };
  }
  if (!Array.isArray(raw)) return { ok: false, error: 'permissions must be a list of { principal, access }' };
  if (raw.length > MAX_SHARE_PERMISSIONS) return { ok: false, error: `At most ${MAX_SHARE_PERMISSIONS} permission entries` };

  const entries: ResolvedSharePermission[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const principal = typeof item?.principal === 'string' ? item.principal.trim() : '';
    const access = item?.access;
    if (!SHARE_ACCESS_LEVELS.includes(access)) {
      return { ok: false, error: 'access must be read, change or full' };
    }
    const known = WELL_KNOWN_PRINCIPALS[principal.toLowerCase()];
    let entry: ResolvedSharePermission;
    if (known) {
      entry = { label: known.label, deviceValue: known.sid, access, broad: BROAD_PRINCIPAL_SIDS.has(known.sid) };
    } else if (PRINCIPAL_PATTERN.test(principal)) {
      const account = principal.slice(principal.indexOf('\\') + 1).trim().toLowerCase();
      entry = { label: principal, deviceValue: principal, access, broad: BROAD_ACCOUNT_NAMES.has(account) };
    } else {
      return {
        ok: false,
        error: `Unknown principal "${principal.slice(0, 80)}": use Everyone, Authenticated Users, Users, Administrators, DOMAIN\\name, or .\\name for a local account`,
      };
    }
    const key = entry.deviceValue.toLowerCase();
    if (seen.has(key)) return { ok: false, error: `${entry.label} is listed more than once` };
    seen.add(key);
    entries.push(entry);
  }

  const broadWrite = entries.some((entry) => entry.broad && entry.access !== 'read');
  if (broadWrite && input.broadWriteAcknowledged !== true) return { ok: false, error: BROAD_WRITE_REFUSAL };
  return { ok: true, entries, broadWrite, defaulted: false };
}

/** Whether a create call would give a broad principal write access (decides four-eyes and the PAM auto-approve bypass). */
export function isBroadWriteShareRequest(toolName: string, input: Record<string, unknown>): boolean {
  if (toolName !== 'create_network_share') return false;
  // Read the list as if acknowledged, so an unacknowledged broad grant still
  // counts as broad (the handler refuses it later, but never more cheaply).
  const resolved = resolveSharePermissions({ permissions: input.permissions, broadWriteAcknowledged: true });
  return resolved.ok ? resolved.broadWrite : true;
}

const ACCESS_LABEL: Record<ShareAccess, string> = { read: 'Read', change: 'Change', full: 'Full control' };

/** "Everyone: Read; CONTOSO\finance: Change" */
export function describeSharePermissions(entries: readonly ResolvedSharePermission[]): string {
  return entries.map((entry) => `${entry.label}: ${ACCESS_LABEL[entry.access]}`).join('; ');
}

/** The plain-language risk line for the card and the reply, or null when there is none to state. */
export function shareRiskStatement(entries: readonly ResolvedSharePermission[]): string | null {
  if (entries.some((entry) => entry.broad && entry.access !== 'read')) {
    return 'RISK: anyone who can reach this computer on the network can open, change or delete these files.';
  }
  if (entries.some((entry) => entry.broad)) {
    return 'Anyone who can reach this computer on the network can open and copy these files.';
  }
  return null;
}

/** Every refusal the create schema, the pre-filing check and the handler share. */
export function createShareInputRefusal(input: Record<string, unknown>): string | null {
  return sharePathRefusal(input.path)
    ?? shareNameRefusal(input.shareName)
    ?? shareDescriptionRefusal(input.description)
    ?? (() => {
      const resolved = resolveSharePermissions(input);
      return resolved.ok ? null : resolved.error;
    })();
}

// ---------------------------------------------------------------------------
// Device scripts. Fixed text: no `{{` placeholders and no interpolation. Keep
// comments out, so the agent's script safety patterns (security.go) only ever
// see the code below.
// ---------------------------------------------------------------------------

const PRELUDE = String.raw`$ErrorActionPreference = 'Stop'
$ConfirmPreference = 'None'
$ProgressPreference = 'SilentlyContinue'
function Write-BreezeResult([int]$Code, [hashtable]$Data) {
  $Data['code'] = $Code
  [Console]::Out.WriteLine('BREEZE_SHARE_RESULT ' + (ConvertTo-Json -InputObject $Data -Compress -Depth 4))
  exit $Code
}
function Stop-Breeze([int]$Code, [string]$Reason) {
  Write-BreezeResult $Code @{ ok = $false; reason = $Reason }
}
$Name = [string]$env:BREEZE_PARAM_SHARENAME
$Reserved = @('ADMIN$', 'IPC$', 'C$', 'PRINT$', 'NETLOGON', 'SYSVOL')
if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$' -or $Name -match '[. ]$' -or $Name.Length -lt 2 -or $Reserved -contains $Name.ToUpperInvariant()) {
  Stop-Breeze 5 'name_blocked'
}
`;

export const CREATE_SHARE_SCRIPT = PRELUDE + String.raw`function Test-Under([string]$Child, [string]$Root) {
  if ([string]::IsNullOrEmpty($Root)) { return $false }
  $R = $Root.TrimEnd('\')
  return ($Child -ieq $R) -or $Child.StartsWith($R + '\', [StringComparison]::OrdinalIgnoreCase)
}
$Path = [string]$env:BREEZE_PARAM_PATH
$Description = [string]$env:BREEZE_PARAM_DESCRIPTION
$PermsJson = [string]$env:BREEZE_PARAM_PERMISSIONS
$Ntfs = [string]$env:BREEZE_PARAM_NTFS
$BroadWrite = [string]$env:BREEZE_PARAM_BROADWRITE
if ($Path -notmatch '^[A-Za-z]:\\' -or $Path.Contains('..') -or $Path.IndexOfAny([char[]]'*?"<>|') -ge 0) { Stop-Breeze 2 'path_invalid' }
if ($Description.Length -gt 256 -or $Description -match '[\x00-\x1f\x7f]') { Stop-Breeze 5 'description_invalid' }
if ($Ntfs -ne 'unchanged' -and $Ntfs -ne 'match_share') { Stop-Breeze 5 'ntfs_invalid' }
$Item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
if ($null -eq $Item -or -not $Item.PSIsContainer) { Stop-Breeze 2 'path_missing' }
$Full = $Item.FullName.TrimEnd('\')
if ($Full -notmatch '^[A-Za-z]:\\.+') { Stop-Breeze 5 'path_root' }
if ($Full -ine $Path.TrimEnd('\')) { Stop-Breeze 2 'path_mismatch' }
function Test-LinkChain($Start) {
  $Cursor = $Start
  while ($null -ne $Cursor) {
    if (($Cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $true }
    $Cursor = $Cursor.Parent
  }
  return $false
}
if (Test-LinkChain $Item) { Stop-Breeze 2 'path_link' }
$Blocked = @($env:windir, $env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $env:ProgramData)
foreach ($Root in $Blocked) { if (Test-Under $Full $Root) { Stop-Breeze 5 'path_system' } }
foreach ($Segment in $Full.Split('\')) {
  if ($Segment -ieq '$Recycle.Bin' -or $Segment -ieq 'System Volume Information') { Stop-Breeze 5 'path_system' }
}
$Profiles = @(Get-CimInstance -ClassName Win32_UserProfile -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.LocalPath })
foreach ($ProfilePath in $Profiles) {
  if ([string]::IsNullOrEmpty($ProfilePath)) { continue }
  $ProfileRoot = $ProfilePath.TrimEnd('\')
  if ($Full -ieq $ProfileRoot -or $Full -ieq (Split-Path -Parent $ProfileRoot)) { Stop-Breeze 5 'path_profile' }
}
if ($null -ne (Get-SmbShare -Name $Name -ErrorAction SilentlyContinue)) { Stop-Breeze 3 'share_exists' }
$OtherShares = @(Get-SmbShare -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ([string]$_.Path).TrimEnd('\') -ieq $Full } | ForEach-Object { [string]$_.Name })
try { $Parsed = ConvertFrom-Json -InputObject $PermsJson } catch { Stop-Breeze 4 'principal_invalid' }
$Perms = @($Parsed)
if ($Perms.Count -lt 1 -or $Perms.Count -gt 10) { Stop-Breeze 4 'principal_invalid' }
$Read = New-Object 'System.Collections.Generic.List[string]'
$Change = New-Object 'System.Collections.Generic.List[string]'
$FullAccess = New-Object 'System.Collections.Generic.List[string]'
$Granted = New-Object 'System.Collections.Generic.List[object]'
foreach ($Entry in $Perms) {
  $Principal = [string]$Entry.p
  $Access = [string]$Entry.a
  if ($Access -ne 'read' -and $Access -ne 'change' -and $Access -ne 'full') { Stop-Breeze 4 'principal_invalid' }
  if ($Principal -match '^S-1-[0-9]+(-[0-9]+)+$') {
    $Identity = $Principal
  } elseif ($Principal -match '^[A-Za-z0-9._-]{1,15}\\[A-Za-z0-9._ -]{1,64}$') {
    $Parts = $Principal.Split([char]92, 2)
    if ($Parts[0] -eq '.') { $Identity = $env:COMPUTERNAME + '\' + $Parts[1] } else { $Identity = $Principal }
  } else {
    Stop-Breeze 4 'principal_invalid'
  }
  try {
    if ($Identity -like 'S-1-*') {
      $Sid = New-Object System.Security.Principal.SecurityIdentifier($Identity)
    } else {
      $Sid = (New-Object System.Security.Principal.NTAccount($Identity)).Translate([System.Security.Principal.SecurityIdentifier])
    }
    $Account = $Sid.Translate([System.Security.Principal.NTAccount]).Value
  } catch {
    Stop-Breeze 4 'principal_unknown'
  }
  $IsBroad = (@('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-546', 'S-1-5-7', 'S-1-5-4', 'S-1-5-2') -contains $Sid.Value) -or ($Sid.Value -match '^S-1-5-21-[0-9-]+-(513|514)$')
  if ($IsBroad -and $Access -ne 'read' -and $BroadWrite -ne 'approved') { Stop-Breeze 4 'principal_broad' }
  if ($Access -eq 'read') { $Read.Add($Account) } elseif ($Access -eq 'change') { $Change.Add($Account) } else { $FullAccess.Add($Account) }
  $Granted.Add(@{ sid = $Sid.Value; access = $Access; identity = $Sid })
}
$ShareArgs = @{ Name = $Name; Path = $Full; ErrorAction = 'Stop' }
if ($Description.Length -gt 0) { $ShareArgs['Description'] = $Description }
if ($Read.Count -gt 0) { $ShareArgs['ReadAccess'] = $Read.ToArray() }
if ($Change.Count -gt 0) { $ShareArgs['ChangeAccess'] = $Change.ToArray() }
if ($FullAccess.Count -gt 0) { $ShareArgs['FullAccess'] = $FullAccess.ToArray() }
try {
  New-SmbShare @ShareArgs | Out-Null
} catch {
  Write-BreezeResult 6 @{ ok = $false; reason = 'os_error'; detail = [string]$_.Exception.Message }
}
$Item = Get-Item -LiteralPath $Full -Force -ErrorAction SilentlyContinue
if ($null -eq $Item -or -not $Item.PSIsContainer -or (Test-LinkChain $Item)) {
  Remove-SmbShare -Name $Name -Force -ErrorAction SilentlyContinue
  Stop-Breeze 2 'path_link'
}
$NtfsResult = 'unchanged'
if ($Ntfs -eq 'match_share') {
  try {
    $Acl = $Item.GetAccessControl('Access')
    foreach ($Grant in $Granted) {
      if ($Grant.access -eq 'full') { $Rights = 'FullControl' } elseif ($Grant.access -eq 'change') { $Rights = 'Modify' } else { $Rights = 'ReadAndExecute' }
      $Rule = New-Object System.Security.AccessControl.FileSystemAccessRule($Grant.identity, $Rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $Acl.AddAccessRule($Rule)
    }
    $Item.SetAccessControl($Acl)
    $NtfsResult = 'applied'
  } catch {
    $NtfsResult = 'failed'
  }
}
$GrantedOut = @($Granted | ForEach-Object { @{ sid = $_.sid; access = $_.access } })
Write-BreezeResult 0 @{ ok = $true; action = 'created'; ntfs = $NtfsResult; otherShares = $OtherShares; granted = $GrantedOut }
`;

export const REMOVE_SHARE_SCRIPT = PRELUDE + String.raw`$Share = Get-SmbShare -Name $Name -ErrorAction SilentlyContinue
if ($null -eq $Share) { Stop-Breeze 2 'share_missing' }
if ($Share.Special -or [string]$Share.ShareType -ne 'FileSystemDirectory') { Stop-Breeze 5 'share_special' }
try {
  Remove-SmbShare -Name $Name -Force -ErrorAction Stop
} catch {
  Write-BreezeResult 6 @{ ok = $false; reason = 'os_error'; detail = [string]$_.Exception.Message }
}
Write-BreezeResult 0 @{ ok = $true; action = 'removed' }
`;

/** Script parameters for a create call. Every value is a string: the agent drops anything else. */
export function createShareParameters(
  input: { path: string; shareName: string; description?: string; ntfs?: NtfsMode },
  entries: readonly ResolvedSharePermission[],
): Record<string, string> {
  return {
    path: input.path,
    sharename: input.shareName,
    description: input.description ?? '',
    permissions: JSON.stringify(entries.map((entry) => ({ p: entry.deviceValue, a: entry.access }))),
    ntfs: input.ntfs ?? 'unchanged',
    // Server-decided, never the model's flag: 'approved' only when the broad
    // write was classified here, so the approval card stated the risk and the
    // call went through four-eyes. The device refuses broad write otherwise.
    broadwrite: entries.some((entry) => entry.broad && entry.access !== 'read') ? 'approved' : 'no',
  };
}

export function removeShareParameters(input: { shareName: string }): Record<string, string> {
  return { sharename: input.shareName };
}

// ---------------------------------------------------------------------------
// Result parsing
// ---------------------------------------------------------------------------

export interface ShareScriptResult {
  ok: boolean;
  code: number;
  /** One of the script's fixed reason tokens; anything else becomes `unknown`. */
  reason?: string;
  ntfs?: 'unchanged' | 'applied' | 'failed';
  /** Other share names of the same folder, filtered to valid share names. */
  otherShares: string[];
  /** OS error text from the device (untrusted, fenced in chat). */
  detail?: string;
}

const KNOWN_REASONS = new Set([
  'name_blocked', 'path_invalid', 'description_invalid', 'ntfs_invalid', 'path_missing', 'path_root',
  'path_mismatch', 'path_link', 'path_system', 'path_profile', 'share_exists', 'principal_invalid',
  'principal_unknown', 'principal_broad', 'os_error', 'share_missing', 'share_special',
]);

/** Reads the script's `BREEZE_SHARE_RESULT {json}` line; null when there is none. */
export function parseShareScriptResult(stdout: string | undefined | null): ShareScriptResult | null {
  if (!stdout) return null;
  const line = stdout.split(/\r?\n/).reverse().find((l) => l.startsWith('BREEZE_SHARE_RESULT '));
  if (!line) return null;
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line.slice('BREEZE_SHARE_RESULT '.length));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const rawShares = Array.isArray(data.otherShares) ? data.otherShares : typeof data.otherShares === 'string' ? [data.otherShares] : [];
  const reason = typeof data.reason === 'string' ? (KNOWN_REASONS.has(data.reason) ? data.reason : 'unknown') : undefined;
  return {
    ok: data.ok === true,
    code: typeof data.code === 'number' ? data.code : -1,
    ...(reason ? { reason } : {}),
    ...(data.ntfs === 'unchanged' || data.ntfs === 'applied' || data.ntfs === 'failed' ? { ntfs: data.ntfs } : {}),
    otherShares: rawShares.filter((s): s is string => typeof s === 'string' && SHARE_NAME_PATTERN.test(s)).slice(0, 20),
    ...(typeof data.detail === 'string' && data.detail.length > 0 ? { detail: data.detail.slice(0, 500) } : {}),
  };
}

/** Breeze-authored message for each refusal token. */
export const SHARE_REASON_MESSAGES: Readonly<Record<string, string>> = {
  name_blocked: 'The share name is not allowed.',
  path_invalid: 'The folder path is not valid.',
  description_invalid: 'The description is not valid.',
  ntfs_invalid: 'The NTFS option is not valid.',
  path_missing: 'That folder does not exist on this computer. Create it first, then share it.',
  path_root: 'Sharing the root of a drive is not allowed.',
  path_mismatch: 'The folder resolved to a different location than the one requested, so it was not shared.',
  path_link: 'The folder is (or sits under) a link or junction, so it was not shared.',
  path_system: 'Windows, program and system folders cannot be shared.',
  path_profile: 'The profiles folder and user profile folders cannot be shared.',
  share_exists: 'A share with that name already exists on this computer. Choose another name; the existing share was not changed.',
  principal_invalid: 'A permission entry was not valid.',
  principal_unknown: 'A person or group in the permission list does not exist on this computer or its domain.',
  principal_broad:
    'A group in the permission list covers (nearly) everyone on the network, so it was not given change or full access. '
    + 'Give it read access, or name it as Everyone, Authenticated Users or Users so the risk is shown and approved.',
  os_error: 'Windows refused the change.',
  share_missing: 'There is no share with that name on this computer.',
  share_special: "That is one of Windows' own shares and cannot be removed here.",
  unknown: 'The device reported an unexpected result.',
};
