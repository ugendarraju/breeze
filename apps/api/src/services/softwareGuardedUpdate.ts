/**
 * fork: guarded Windows software updates for the device Software tab.
 *
 * A silent installer refuses to run while another process holds its files
 * (OBS Studio: "Files modified by the installer are currently in use", exit 6,
 * because Chrome/Opera had loaded the OBS virtual-camera DLL). Every Windows
 * update from the Software tab therefore runs as server-authored PowerShell,
 * as SYSTEM, through the raw script dispatch path:
 *
 *  - a short DETECT script lists, per package, the programs whose executable
 *    or a loaded module lives in the package's install folder;
 *  - the UPDATE script updates packages nobody is blocking right away, then,
 *    per mode, either waits for the blocking programs to close ('wait') or
 *    force-stops them ('force', the technician's "Close & update"), and runs
 *    `winget upgrade --exact --id <id> --source winget` for each package.
 *
 * Both print one `BREEZE_SOFTWARE_UPDATE {json}` line per package so the API can
 * report blockers and outcomes. Folders and ids are validated here and embedded
 * as single-quoted literals. Core Windows processes, the shell, the script and
 * its parents (the agent) are never stopped.
 */
import { WINGET_PACKAGE_ID_RE } from '../routes/devices/softwareUpdateMatch';

export const DETECT_PROVENANCE = 'software_update_detect';
export const UPDATE_PROVENANCE = 'software_update_guarded';
export const DETECT_TIMEOUT_SECONDS = 60;
/** How long a 'wait' run waits for blocking programs to close (all packages share it). */
export const BLOCKER_WAIT_SECONDS = 600;
export const MARKER = 'BREEZE_SOFTWARE_UPDATE';

/** Script timeout: the blocker wait plus ~5 minutes per package, within the agent's 1h cap. */
export function updateTimeoutSeconds(packageCount: number): number {
  return Math.min(3600, BLOCKER_WAIT_SECONDS + 300 * Math.max(1, packageCount) + 60);
}

/** Folder names too broad to stop "everything inside" (matched on the last segment). */
const BROAD_LEAF_NAMES = new Set([
  'program files', 'program files (x86)', 'common files', 'windowsapps', 'windows', 'system32', 'syswow64',
  'microsoft', 'programs', 'temp', 'tmp', 'packages', 'appdata', 'local', 'locallow', 'roaming',
  'programdata', 'users', 'windows nt', 'windowspowershell', 'microsoft shared',
]);
/** Top-level folders whose contents are never an app's own folder at shallow depth. */
const SYSTEM_ROOTS = new Set(['windows', '$recycle.bin', 'system volume information', 'recovery', 'boot']);
const NON_APP_UNINSTALLERS = new Set(['msiexec.exe', 'rundll32.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'wscript.exe', 'cscript.exe']);

/**
 * Validate an install folder: absolute drive path, specific to one app, not a
 * shared or system root. Returns the normalized folder (no trailing slash) or null.
 */
export function safeAppFolder(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^"+|"+$/g, '').replace(/[\\/]+$/, '');
  // Control characters, wildcards and quotes never belong in a folder we embed.
  if (!trimmed || /[\x00-\x1f*?"<>|]/.test(trimmed)) return null;
  const normalized = trimmed.replace(/\//g, '\\');
  const match = /^([A-Za-z]):\\(.+)$/.exec(normalized);
  if (!match) return null;
  const segments = match[2]!.split('\\');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null;
  const lower = segments.map((s) => s.toLowerCase());
  if (SYSTEM_ROOTS.has(lower[0]!)) return null;
  if (BROAD_LEAF_NAMES.has(lower[lower.length - 1]!)) return null;
  if (lower.includes('windowsapps') || lower.includes('common files')) return null;
  // Program Files\<App>, Tools\<App>: at least two levels below the drive.
  if (segments.length < 2) return null;
  // ProgramData\<Vendor>\<App>, Users\<name>\AppData\Local\<App>: need more depth.
  if (lower[0] === 'programdata' && segments.length < 3) return null;
  if (lower[0] === 'users' && segments.length < 5) return null;
  return `${match[1]!.toUpperCase()}:\\${segments.join('\\')}`;
}

/** The folder of the uninstaller exe in an uninstall string, unless it's a generic host (msiexec etc.). */
export function folderFromUninstallString(uninstall: string | null | undefined): string | null {
  if (!uninstall) return null;
  const quoted = /^\s*"([^"]+?\.exe)"/i.exec(uninstall);
  const bare = quoted ? null : /^\s*([A-Za-z]:\\[^"]*?\.exe)(?=\s|$)/i.exec(uninstall);
  const exe = quoted?.[1] ?? bare?.[1];
  if (!exe) return null;
  const parts = exe.replace(/\//g, '\\').split('\\');
  const file = parts.pop()!.toLowerCase();
  if (NON_APP_UNINSTALLERS.has(file)) return null;
  return parts.join('\\');
}

/** Install folder for a software row: InstallLocation, else the uninstaller's folder. */
export function resolveAppFolder(row: { installLocation: string | null; uninstallString: string | null }): string | null {
  return safeAppFolder(row.installLocation) ?? safeAppFolder(folderFromUninstallString(row.uninstallString));
}

export interface GuardedPackage {
  packageId: string;
  /** Display name (for messages); any text, embedded as a literal. */
  name: string;
  /** Install folder from resolveAppFolder, or null (then no blocker detection). */
  folder: string | null;
}

export type UpdateMode = 'wait' | 'force';

const psLiteral = (value: string) => `'${value.replace(/[\r\n]/g, ' ').replace(/'/g, "''")}'`;

function packagesBlock(packages: GuardedPackage[]): string {
  if (packages.length === 0) throw new Error('no packages');
  const rows = packages.map((p) => {
    if (!WINGET_PACKAGE_ID_RE.test(p.packageId)) throw new Error('invalid winget package id');
    if (p.folder !== null && safeAppFolder(p.folder) !== p.folder) throw new Error('unsafe install folder');
    const dir = p.folder === null ? '$null' : psLiteral(p.folder);
    return `  @{ Id = ${psLiteral(p.packageId)}; Name = ${psLiteral(p.name.slice(0, 200))}; Dir = ${dir} }`;
  });
  return `$packages = @(\n${rows.join(',\n')}\n)`;
}

const PACKAGES_HEADER = 'BREEZE_PACKAGES';

/** A comment line listing the batch, so the API can show per-package status while it runs. */
function packagesHeader(packages: GuardedPackage[]): string {
  const list = packages.map((p) => ({ packageId: p.packageId, name: p.name.replace(/[\r\n]/g, ' ').slice(0, 200) }));
  return `# ${PACKAGES_HEADER} ${JSON.stringify(list)}`;
}

/** The batch listed in an update script's header line (empty when absent or malformed). */
export function parsePackagesHeader(content: string | null | undefined): Array<{ packageId: string; name: string }> {
  const match = new RegExp(`^# ${PACKAGES_HEADER} (.+)$`, 'm').exec(content ?? '');
  if (!match) return [];
  try {
    const list = JSON.parse(match[1]!) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .filter((p): p is { packageId: string; name: string } =>
        !!p && typeof p === 'object' && typeof (p as Record<string, unknown>).packageId === 'string'
        && typeof (p as Record<string, unknown>).name === 'string')
      .map((p) => ({ packageId: p.packageId, name: p.name }));
  } catch {
    return [];
  }
}

/** Installer/winget messages worth showing a technician, most specific first. */
const KNOWN_ERRORS: Array<[RegExp, string]> = [
  [/currently in use by a different application/i, 'Files are in use by another program'],
  [/msstore.{0,40}agreements|requires that you view the following agreements/i, 'The Microsoft Store source needs interactive acceptance'],
  [/No installed package found/i, 'winget could not find the installed package'],
  [/No (?:available|applicable) (?:upgrade|update)/i, 'No newer version is available from winget'],
  [/winget was not found/i, 'winget is not available on this device'],
  [/requires? (?:a )?(?:restart|reboot)/i, 'A restart is required'],
];

/**
 * fork: the agent's hang watcher stops an installer that waits on a dialog nobody
 * can see and reports "<exe> is waiting for input on a hidden window: '<title>: <text>'".
 * Matched up to the end of the line, not to a closing quote: the dialog text can
 * itself contain an apostrophe.
 */
const HIDDEN_WINDOW_RE = /(?:^|: |\n)((?:process \d+|[^:\r\n]+?) is waiting for input on a hidden window: [^\r\n]*)/m;

/** A one-line reason for a failed update, for the Software tab; the full text stays in the command result. */
export function summarizeUpdateError(text: string | null | undefined): string {
  const raw = (text ?? '').trim();
  if (!raw) return 'The update failed without an error message';
  const hidden = HIDDEN_WINDOW_RE.exec(raw);
  if (hidden) return hidden[1]!.trim().slice(0, 200);
  const parts: string[] = [];
  for (const [pattern, label] of KNOWN_ERRORS) if (pattern.test(raw)) parts.push(label);
  const installer = /Installer failed with exit code:\s*(-?\d+)/i.exec(raw);
  if (installer) parts.push(`installer exit code ${installer[1]}`);
  if (parts.length > 0) return parts.join(', ');
  const status = /exit status (0x[0-9a-f]+|-?\d+)/i.exec(raw);
  return status ? `The update failed (exit ${status[1]})` : raw.split(/\r?\n/)[0]!.slice(0, 200);
}

/** Shared helpers: blocker detection (never the script, its parents, or core Windows processes). */
const COMMON = `$ErrorActionPreference = 'Continue'
$protected = @('System','Idle','Registry','smss','csrss','wininit','winlogon','services','lsass','svchost','dwm','fontdrvhost','MsMpEng','explorer','sihost','ctfmon','breeze-agent','breeze-helper','Breeze Helper','breeze-user-helper','breeze-desktop-helper','breeze-watchdog','breeze-backup')
# Shared runtimes many apps host (Teams, new Outlook, Widgets, the Breeze tray): close only
# the instances that hold the files, never every copy on the PC.
$sharedRuntimes = @('msedgewebview2')
$skip = New-Object 'System.Collections.Generic.HashSet[int]'
$cur = $PID
for ($i = 0; $i -lt 16 -and $cur; $i++) {
  [void]$skip.Add([int]$cur)
  $cur = (Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue).ParentProcessId
}

$rmReady = $false
try {
  Add-Type -ErrorAction Stop -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class BreezeRm {
  [StructLayout(LayoutKind.Sequential)] struct UniqueProcess { public int Id; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct ProcessInfo {
    public UniqueProcess Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
    public int Type; public int Status; public int Session;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, UniqueProcess[] apps, uint nSvc, string[] svc);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] ProcessInfo[] info, ref uint reasons);
  public static List<int> Holders(string[] files) {
    var ids = new List<int>();
    uint h;
    if (RmStartSession(out h, 0, Guid.NewGuid().ToString()) != 0) return ids;
    try {
      if (RmRegisterResources(h, (uint)files.Length, files, 0, null, 0, null) != 0) return ids;
      uint needed = 0, count = 0, reasons = 0;
      if (RmGetList(h, out needed, ref count, null, ref reasons) != 234 || needed == 0) return ids;
      var info = new ProcessInfo[needed];
      count = needed;
      if (RmGetList(h, out needed, ref count, info, ref reasons) != 0) return ids;
      for (int i = 0; i < count; i++) ids.Add(info[i].Process.Id);
    } finally { RmEndSession(h); }
    return ids;
  }
  // Loaded modules of ANY process, 32-bit (WOW64) included. Process.Modules from a
  // 64-bit PowerShell lists only a 32-bit process's 64-bit modules, and Restart
  // Manager does not report loaded DLLs: a 32-bit app that loaded a plugin from the
  // install folder (ASUS asus_framework.exe with OBS's graphics-hook32.dll) was invisible.
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("psapi.dll")] static extern bool EnumProcessModulesEx(IntPtr h, [Out] IntPtr[] mods, uint cb, out uint needed, uint filter);
  [DllImport("psapi.dll", CharSet = CharSet.Unicode)] static extern uint GetModuleFileNameExW(IntPtr h, IntPtr mod, System.Text.StringBuilder name, uint size);
  public static bool LoadsUnder(int pid, string[] prefixes) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return false;
    try {
      uint needed;
      var mods = new IntPtr[1024];
      if (!EnumProcessModulesEx(h, mods, (uint)(IntPtr.Size * mods.Length), out needed, 0x03)) return false;
      int n = (int)(needed / (uint)IntPtr.Size);
      if (n > mods.Length) {
        mods = new IntPtr[n];
        if (!EnumProcessModulesEx(h, mods, (uint)(IntPtr.Size * n), out needed, 0x03)) return false;
        n = Math.Min(n, (int)(needed / (uint)IntPtr.Size));
      }
      var sb = new System.Text.StringBuilder(1024);
      for (int i = 0; i < n; i++) {
        sb.Length = 0;
        if (GetModuleFileNameExW(h, mods[i], sb, (uint)sb.Capacity) == 0) continue;
        var name = sb.ToString();
        foreach (var prefix in prefixes) { if (name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return true; }
      }
    } finally { CloseHandle(h); }
    return false;
  }
}
"@
  $rmReady = $true
} catch {}

function Get-Blockers([string]$dir) {
  $found = @()
  if (-not $dir) { return ,$found }
  $prefix = $dir + '\\'
  # Installers also check copies they keep outside the install folder: OBS's
  # installer refuses (exit 6) while any process has %ProgramData%\\obs-studio-hook\\
  # graphics-hook*.dll loaded. So also watch ProgramData folders named after the
  # install folder (no trailing separator: "obs-studio" covers "obs-studio-hook").
  $prefixes = @($prefix)
  $leaf = Split-Path -Leaf $dir
  if ($env:ProgramData -and $leaf.Length -ge 3) { $prefixes += (Join-Path $env:ProgramData $leaf) }
  foreach ($proc in Get-Process) {
    if ($skip.Contains($proc.Id) -or ($protected -contains $proc.ProcessName)) { continue }
    $hit = $false
    try { if ($proc.Path -and $proc.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $hit = $true } } catch {}
    if (-not $hit -and $rmReady) {
      try { if ([BreezeRm]::LoadsUnder($proc.Id, [string[]]$prefixes)) { $hit = $true } } catch {}
    }
    if (-not $hit -and -not $rmReady) {
      try {
        foreach ($m in $proc.Modules) {
          foreach ($p in $prefixes) { if ($m.FileName -and $m.FileName.StartsWith($p, [StringComparison]::OrdinalIgnoreCase)) { $hit = $true } }
          if ($hit) { break }
        }
      } catch {}
    }
    if ($hit) { $found += $proc }
  }
  # Also ask Windows' Restart Manager (what installers use for "files in use"):
  # it sees open file handles, not just loaded modules.
  if ($rmReady) {
    $files = @(Get-ChildItem -LiteralPath $dir -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 4000 -ExpandProperty FullName)
    if ($files.Count -gt 0) {
      foreach ($holder in [BreezeRm]::Holders([string[]]$files)) {
        if ($skip.Contains($holder) -or ($found | Where-Object { $_.Id -eq $holder })) { continue }
        $proc = Get-Process -Id $holder -ErrorAction SilentlyContinue
        if ($proc -and -not ($protected -contains $proc.ProcessName)) { $found += $proc }
      }
    }
  }
  return ,$found
}

# The program that started this one, if it is safe to close: not Windows, a service,
# Explorer or Breeze itself. Child processes of the same program are skipped over.
function Get-Launcher([int]$id) {
  $cur = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 8 -and $cur; $i++) {
    $par = Get-CimInstance Win32_Process -Filter "ProcessId=$($cur.ParentProcessId)" -ErrorAction SilentlyContinue
    if (-not $par) { return $null }
    # A reused PID belongs to a newer process, not the real parent.
    if ($par.CreationDate -gt $cur.CreationDate) { return $null }
    if ($par.ExecutablePath -and $cur.ExecutablePath -and $par.ExecutablePath -eq $cur.ExecutablePath) { $cur = $par; continue }
    $name = [IO.Path]::GetFileNameWithoutExtension([string]$par.Name)
    if ($skip.Contains([int]$par.ProcessId) -or ($protected -contains $name) -or $par.SessionId -eq 0) { return $null }
    if (-not $par.ExecutablePath -or $par.ExecutablePath.StartsWith($env:SystemRoot, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    if (Get-CimInstance Win32_Service -Filter "ProcessId=$($par.ProcessId)" -ErrorAction SilentlyContinue) { return $null }
    return (Get-Process -Id $par.ProcessId -ErrorAction SilentlyContinue)
  }
  return $null
}

# Identifies one run of a program: a PID can be reused, a PID plus start time cannot.
function Get-InstanceKey($proc) {
  $start = ''
  try { $start = $proc.StartTime.Ticks } catch {}
  return "$($proc.Id)|$start"
}

function Get-Labels($procs) {
  $labels = @()
  foreach ($p in $procs) {
    $label = $null
    try { $label = $p.MainModule.FileVersionInfo.FileDescription } catch {}
    if ([string]::IsNullOrWhiteSpace($label)) { $label = $p.ProcessName }
    $labels += $label.Trim()
  }
  return ,@($labels | Sort-Object -Unique)
}

function Write-Marker($data) {
  Write-Output ('${MARKER} ' + (ConvertTo-Json -InputObject $data -Compress -Depth 4))
}
`;

/** Detect-only: one marker per package with the programs holding its folder. Stops nothing. */
export function buildDetectScript(packages: GuardedPackage[]): string {
  return `# Breeze: find programs blocking software updates (server-generated, read-only)
${packagesBlock(packages)}
${COMMON}
foreach ($pkg in $packages) {
  $programs = @()
  if ($pkg.Dir) { $programs = Get-Labels (Get-Blockers $pkg.Dir) }
  Write-Marker ([ordered]@{ phase = 'detect'; packageId = $pkg.Id; programs = $programs })
}
exit 0
`;
}

/** How long a graceful close waits for apps asked to close before force-stopping them. */
export const GRACEFUL_CLOSE_SECONDS = 60;

/**
 * fork: graceful close (gate-triggered unattended runs: idle / deadline / nobody
 * signed in). In the first round only, each target with a main window is asked to
 * close (CloseMainWindow) so it can save, and the script waits up to 60 s for those
 * to exit; whatever is left goes on to the unchanged Stop-Process path. Run as
 * SYSTEM from session 0 this often cannot reach the user's windows (no main window
 * handle is visible), so nothing is waited for and the log says so.
 */
const GRACEFUL_CLOSE_BLOCK = `      if ($round -eq 1) {
        $asked = @()
        foreach ($t in $targets) {
          $sent = $false
          $tp = $null
          try { $tp = $t.Path } catch {}
          try { if ($t.MainWindowHandle -ne [IntPtr]::Zero) { $sent = $t.CloseMainWindow() } } catch {}
          if ($sent) { $asked += [pscustomobject]@{ Proc = $t; Path = $tp } }
        }
        if ($asked.Count -gt 0) {
          Write-Output "Graceful close: asked $(($asked | ForEach-Object { $_.Proc.ProcessName }) -join ', ') to close for $($pkg.Name); waiting up to $graceSeconds seconds"
          $graceUntil = (Get-Date).AddSeconds($graceSeconds)
          while ((Get-Date) -lt $graceUntil -and @($asked | Where-Object { -not (Test-Exited $_.Proc) }).Count -gt 0) { Start-Sleep -Seconds 2 }
          foreach ($a in $asked) {
            if (Test-Exited $a.Proc) {
              if ($a.Path) { [void]$stoppedPaths.Add($a.Path) }
              Write-Output "Graceful close: $($a.Proc.ProcessName) (PID $($a.Proc.Id)) closed on request"
            } else {
              Write-Output "Graceful close: $($a.Proc.ProcessName) (PID $($a.Proc.Id)) did not close within $graceSeconds seconds; force-stopping it"
            }
          }
          $targets = @($targets | Where-Object { -not (Test-Exited $_) })
        } else {
          Write-Output "Graceful close: no window of the blocking programs could be asked to close from this session; force-stopping them"
        }
      }
`;

/**
 * 'force': stop every blocker (the technician confirmed). Only emitted in force mode.
 * Closes the whole app (every process with a blocker's executable path), not just the
 * process holding the file: multi-process apps respawn a killed helper within seconds
 * (Chrome reloads OBS's virtual camera). Up to 3 rounds; Windows' own executables are
 * never widened to all their instances.
 */
function forceBlock(graceful: boolean): string {
  return `    $stoppedPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $closedLaunchers = New-Object 'System.Collections.Generic.HashSet[string]'
    for ($round = 1; $round -le 4 -and $blockers.Count -gt 0; $round++) {
      $paths = @($blockers | Where-Object { $sharedRuntimes -notcontains $_.ProcessName } | ForEach-Object { try { $_.Path } catch { $null } } | Where-Object { $_ -and -not $_.StartsWith($env:SystemRoot, [StringComparison]::OrdinalIgnoreCase) } | Sort-Object -Unique)
      $targets = @($blockers)
      if ($paths.Count -gt 0) {
        foreach ($p in Get-Process) {
          if ($skip.Contains($p.Id) -or ($protected -contains $p.ProcessName) -or ($targets | Where-Object { $_.Id -eq $p.Id })) { continue }
          $pp = $null
          try { $pp = $p.Path } catch {}
          if ($pp -and ($paths -contains $pp)) { $targets += $p }
        }
      }
      # A blocker that is back after being closed, started again by the very program
      # instance that started the copy we closed, has a launcher restarting it (ASUS
      # ArmourySocketServer relaunched asus_framework): close that launcher too. A copy
      # reopened from somewhere else (the user clicking a link in Outlook) never qualifies.
      foreach ($b in $blockers) {
        $bp = $null
        try { $bp = $b.Path } catch {}
        $l = Get-Launcher $b.Id
        if (-not $l) { continue }
        $key = Get-InstanceKey $l
        if ($bp -and $stoppedPaths.Contains($bp) -and $closedLaunchers.Contains($key) -and -not ($targets | Where-Object { $_.Id -eq $l.Id })) {
          $targets += $l
          Write-Output "$($b.ProcessName) came back after being closed; also closing $($l.ProcessName) (PID $($l.Id)), which restarts it"
        } else {
          [void]$closedLaunchers.Add($key)
        }
      }
${graceful ? GRACEFUL_CLOSE_BLOCK : ''}      foreach ($t in $targets) {
        $tp = $null
        try { $tp = $t.Path } catch {}
        try {
          Stop-Process -Id $t.Id -Force -ErrorAction Stop
          if ($tp) { [void]$stoppedPaths.Add($tp) }
          Write-Output "Stopped $($t.ProcessName) (PID $($t.Id)) for $($pkg.Name)"
        } catch {
          Write-Output "Could not stop $($t.ProcessName) (PID $($t.Id)): $($_.Exception.Message)"
        }
      }
      Start-Sleep -Seconds 3
      $blockers = Get-Blockers $pkg.Dir
      # Launchers can take several seconds to bring a closed program back (ASUS
      # ArmourySocketServer took more than 3): look once more before calling it clear.
      if ($blockers.Count -eq 0 -and $stoppedPaths.Count -gt 0) {
        Start-Sleep -Seconds 8
        $blockers = Get-Blockers $pkg.Dir
      }
    }`;
}

/** 'wait': poll until the user has closed the blockers or the shared deadline passes. */
const WAIT_BLOCK = `    $names = (Get-Labels $blockers) -join ', '
    Write-Output "Waiting for $names to close so $($pkg.Name) can update..."
    while ($blockers.Count -gt 0 -and (Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 15
      $blockers = Get-Blockers $pkg.Dir
    }`;

export interface GuardedUpdateOptions {
  /** Force mode only: ask apps to close (60 s) before force-stopping them. */
  graceful?: boolean;
  /** The software_update_gate command this run answers (a header line, for dedupe). */
  gateCommandId?: string;
  /** Why the gate let the update run (an enum value, e.g. 'idle' or 'agent_unsupported'). */
  gateReason?: string;
}

const GATE_HEADER = 'BREEZE_GATE';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GATE_REASON_RE = /^[a-z_]{1,40}$/;

/**
 * The header line naming the gate a gate-triggered run answers, optionally
 * followed by the reason. Dedupe matches on the id prefix, without the reason.
 */
export function gateHeaderLine(gateCommandId: string, reason?: string): string {
  if (!UUID_RE.test(gateCommandId)) throw new Error('invalid gate command id');
  if (reason !== undefined && !GATE_REASON_RE.test(reason)) throw new Error('invalid gate reason');
  return `# ${GATE_HEADER} ${gateCommandId.toLowerCase()}${reason ? ` ${reason}` : ''}`;
}

/** The gate id and reason from a gate-triggered update script, or null. */
export function parseGateHeader(content: string | null | undefined): { gateCommandId: string; reason: string | null } | null {
  const match = /^# BREEZE_GATE ([0-9a-f-]{36})(?: ([a-z_]{1,40}))?\r?$/m.exec(content ?? '');
  if (!match || !UUID_RE.test(match[1]!)) return null;
  return { gateCommandId: match[1]!, reason: match[2] ?? null };
}

/** Update: unblocked packages first, then wait for (or force-stop) blockers and update the rest. */
export function buildGuardedUpdateScript(packages: GuardedPackage[], mode: UpdateMode, options: GuardedUpdateOptions = {}): string {
  const graceful = mode === 'force' && options.graceful === true;
  const block = mode === 'force' ? forceBlock(graceful) : WAIT_BLOCK;
  return `# Breeze: guarded software update (server-generated, mode: ${mode}${graceful ? ', graceful close' : ''})
${packagesHeader(packages)}
${options.gateCommandId ? `${gateHeaderLine(options.gateCommandId, options.gateReason)}\n` : ''}${packagesBlock(packages)}
# mode: ${mode}
$waitSeconds = ${BLOCKER_WAIT_SECONDS}
${COMMON}${graceful ? `$graceSeconds = ${GRACEFUL_CLOSE_SECONDS}
function Test-Exited($p) {
  try { $p.Refresh(); return $p.HasExited } catch { return -not (Get-Process -Id $p.Id -ErrorAction SilentlyContinue) }
}
` : ''}
# winget for SYSTEM: the newest App Installer under WindowsApps, else PATH.
$wingetPath = $null
$candidates = Get-ChildItem -Path (Join-Path $env:ProgramFiles 'WindowsApps') -Filter 'Microsoft.DesktopAppInstaller_*_x64__8wekyb3d8bbwe' -Directory -ErrorAction SilentlyContinue |
  ForEach-Object {
    $version = $null
    if ($_.Name -match '_(\\d+(?:\\.\\d+)+)_') { $version = [version]$Matches[1] }
    [pscustomobject]@{ Path = (Join-Path $_.FullName 'winget.exe'); Version = $version }
  } |
  Where-Object { $_.Version -and (Test-Path $_.Path) } |
  Sort-Object Version -Descending
if ($candidates) { $wingetPath = @($candidates)[0].Path }
if (-not $wingetPath) {
  $cmd = Get-Command winget.exe -ErrorAction SilentlyContinue
  if ($cmd) { $wingetPath = $cmd.Source }
}
if (-not $wingetPath) { Write-Output 'winget was not found on this device.'; exit 1 }

# fork: the tail of winget's own newest log, from the first diagnostic folder that exists.
function Write-WingetDiagTail {
  $dirs = @()
  if ($env:LOCALAPPDATA) { $dirs += Join-Path $env:LOCALAPPDATA 'Packages\\Microsoft.DesktopAppInstaller_8wekyb3d8bbwe\\LocalState\\DiagOutputDir' }
  if ($env:TEMP) { $dirs += Join-Path $env:TEMP 'WinGet\\defaultState' }
  $dirs += Join-Path $env:SystemRoot 'SystemTemp\\WinGet\\defaultState'
  foreach ($dir in $dirs) {
    if (-not (Test-Path -LiteralPath $dir)) { continue }
    $log = Get-ChildItem -LiteralPath $dir -Filter 'WinGet-*.log' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($log) {
      Write-Output "Last lines of the winget log ($($log.FullName)):"
      Get-Content -LiteralPath $log.FullName -Tail 30 -ErrorAction SilentlyContinue
    }
    return
  }
}

# fork: winget's uninstallPrevious (e.g. Linphone's NSIS package) runs the old version's
# QuietUninstallString when its Uninstall entry has one, else the interactive UninstallString
# (winget-cli UninstallFlow.cpp, GetUninstallInfo). An interactive NSIS uninstaller copies itself
# to TEMP, returns 0 at once, and the copy waits forever on a dialog on the hidden service
# desktop. So for the package's own entries that lack one, a QuietUninstallString is set for the
# duration of the upgrade. DECISION: Silent switches are taken from the detected installer engine
# (NSIS/Inno), not guessed; unknown engines still get no switches. Only a bare-exe
# UninstallString qualifies, because NSIS needs _?= last (same rules as the agent's
# software_uninstall_engine.go).
# NSIS: the uninstaller's firstheader (FH_FLAGS_UNINSTALL, 0xDEADBEEF, 'NullsoftInst') at a
# 512-byte boundary, where NSIS's own loader looks for it; read at most 4 MB.
function Test-NsisUninstaller([string]$exe) {
  $fs = $null
  try {
    $fs = [IO.File]::Open($exe, 'Open', 'Read', 'ReadWrite')
    $buf = New-Object byte[] 512
    for ($pos = 0; $pos -lt 4MB; $pos += 512) {
      $n = 0
      while ($n -lt 512) { $r = $fs.Read($buf, $n, 512 - $n); if ($r -le 0) { break }; $n += $r }
      if ($n -ge 20) {
        $flags = [BitConverter]::ToInt32($buf, 0)
        # -559038737 is 0xDEADBEEF as Int32; -16 is ~FH_FLAGS_MASK.
        if ((($flags -band -16) -eq 0) -and ($flags -band 1) -and [BitConverter]::ToInt32($buf, 4) -eq -559038737 -and [Text.Encoding]::ASCII.GetString($buf, 8, 12) -ceq 'NullsoftInst') { return $true }
      }
      if ($n -lt 512) { return $false }
    }
    return $false
  } catch { return $false } finally { if ($fs) { $fs.Dispose() } }
}

# The uninstaller of an UninstallString that is only an exe path (quoted or not), else $null.
function Get-BareUninstaller([string]$cmd) {
  $s = "$cmd".Trim()
  if ($s.StartsWith('"')) {
    $end = $s.IndexOf('"', 1)
    if ($end -lt 0 -or $s.Substring($end + 1).Trim()) { return $null }
    $s = $s.Substring(1, $end - 1)
  }
  if ($s -notmatch '^[A-Za-z]:' -or $s.IndexOfAny([char[]]'"*?<>|') -ge 0 -or -not $s.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { return $null }
  return $s
}

# Sets the derived QuietUninstallString on the package's entries (InstallLocation or the
# uninstaller's folder equals $pkg.Dir) and records each in $quietSet for Restore-QuietUninstall.
function Set-EngineQuietUninstall($pkg) {
  if (-not $pkg.Dir) { return }
  $want = $pkg.Dir.TrimEnd('\\')
  foreach ($root in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall')) {
    foreach ($key in @(Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {
      try {
        $p = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction Stop
        if ($p.QuietUninstallString -or $p.WindowsInstaller -eq 1) { continue }
        $exe = Get-BareUninstaller $p.UninstallString
        if (-not $exe) { continue }
        $exeDir = $exe.Substring(0, $exe.LastIndexOf('\\'))
        $loc = "$($p.InstallLocation)".Trim().Trim('"').TrimEnd('\\')
        if (-not ($loc -ieq $want -or $exeDir.TrimEnd('\\') -ieq $want)) { continue }
        $quiet = $null
        if ($p.'Inno Setup: App Path' -and (Split-Path -Leaf $exe) -like 'unins[0-9][0-9][0-9].exe') {
          $engine = 'Inno Setup'
          $quiet = '"' + $exe + '" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
        } elseif (Test-NsisUninstaller $exe) {
          $engine = 'NSIS'
          # _?= runs the uninstaller in place (no TEMP copy, so the caller waits for it); it must
          # be the last parameter and stay unquoted even with spaces (NSIS manual 3.2.2).
          $quiet = '"' + $exe + '" /S _?=' + $exeDir + '\\'
        }
        if (-not $quiet) { continue }
        Set-ItemProperty -LiteralPath $key.PSPath -Name QuietUninstallString -Value $quiet -ErrorAction Stop
        [void]$quietSet.Add([pscustomobject]@{ Key = $key.PSPath; Name = $key.Name; Value = $quiet })
        Write-Output "Set a temporary $engine QuietUninstallString on $($key.Name) so winget removes the old version silently: $quiet"
      } catch {}
    }
  }
}

# Removes what Set-EngineQuietUninstall set, unless the key is gone or the new version rewrote the value.
function Restore-QuietUninstall($set) {
  foreach ($q in $set) {
    try {
      if (-not (Test-Path -LiteralPath $q.Key)) { continue }
      $now = (Get-ItemProperty -LiteralPath $q.Key -Name QuietUninstallString -ErrorAction SilentlyContinue).QuietUninstallString
      if ($now -ceq $q.Value) { Remove-ItemProperty -LiteralPath $q.Key -Name QuietUninstallString -ErrorAction Stop }
    } catch { Write-Output "Could not remove the temporary QuietUninstallString from $($q.Name): $($_.Exception.Message)" }
  }
}

# Packages nobody is blocking go first, so one open program can't hold up the rest.
$ordered = @($packages | Sort-Object { (Get-Blockers $_.Dir).Count -gt 0 })
$deadline = (Get-Date).AddSeconds($waitSeconds)
$failed = $false

foreach ($pkg in $ordered) {
  $blockers = Get-Blockers $pkg.Dir
  if ($blockers.Count -gt 0) {
${block}
    $blockers = Get-Blockers $pkg.Dir
    if ($blockers.Count -gt 0) {
      Write-Marker ([ordered]@{ phase = 'update'; packageId = $pkg.Id; name = $pkg.Name; outcome = 'blocked'; exitCode = $null; programs = (Get-Labels $blockers) })
      $failed = $true
      continue
    }
  }

  Write-Output "Updating $($pkg.Name) ($($pkg.Id))..."
  # fork: --log is the INSTALLER log: winget passes the path to the installer, which
  # writes it only when its manifest declares a log switch. winget's own log goes to
  # its diagnostic folder (see Write-WingetDiagTail); --verbose-logs makes it useful.
  $wingetLog = Join-Path $env:SystemRoot ('Temp\\breeze-winget-' + $pkg.Id + '.log')
  # winget downloads before it installs, so a program can grab the app's files after the
  # check above. On a failure, look again: force mode closes what it finds and retries
  # once; wait mode reports the package as blocked by those programs.
  $code = $null
  $blockers = @()
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    $quietSet = New-Object System.Collections.ArrayList
    try {
      try { Set-EngineQuietUninstall $pkg } catch { Write-Output "Could not prepare a silent uninstall for $($pkg.Name): $($_.Exception.Message)" }
      & $wingetPath upgrade --exact --id $pkg.Id --source winget --include-unknown --silent --accept-source-agreements --accept-package-agreements --disable-interactivity --log $wingetLog --verbose-logs
      $code = $LASTEXITCODE
    } finally {
      Restore-QuietUninstall $quietSet
    }
    if ($code -eq 0 -or $code -eq -1978335189) { break }
    $blockers = @()
    if ($pkg.Dir) { $blockers = Get-Blockers $pkg.Dir }
${mode === 'force' ? `    if ($attempt -lt 2 -and $blockers.Count -gt 0) {
      Write-Output "The update failed while $((Get-Labels $blockers) -join ', ') had $($pkg.Name) files open; closing them and retrying once..."
${block}
      continue
    }
` : ''}    break
  }
  if ($code -eq 0) {
    Write-Marker ([ordered]@{ phase = 'update'; packageId = $pkg.Id; name = $pkg.Name; outcome = 'updated'; exitCode = 0; programs = @() })
  } elseif ($code -eq -1978335189) {
    # 0x8A15002B: no applicable upgrade (already current).
    Write-Marker ([ordered]@{ phase = 'update'; packageId = $pkg.Id; name = $pkg.Name; outcome = 'up_to_date'; exitCode = $code; programs = @() })
  } else {
    $after = Get-Labels $blockers
    $outcome = 'failed'
    if ($after.Count -gt 0) { $outcome = 'blocked' }
    Write-Marker ([ordered]@{ phase = 'update'; packageId = $pkg.Id; name = $pkg.Name; outcome = $outcome; exitCode = $code; programs = $after })
    if (Test-Path -LiteralPath $wingetLog) {
      Write-Output "Last lines of the installer log ($wingetLog):"
      Get-Content -LiteralPath $wingetLog -Tail 30 -ErrorAction SilentlyContinue
    }
    Write-WingetDiagTail
    $failed = $true
  }
}

if ($failed) { exit 1 }
exit 0
`;
}

export type DetectMarker = { phase: 'detect'; packageId: string; programs: string[] };
export type UpdateOutcome = 'updated' | 'up_to_date' | 'blocked' | 'failed';
export type UpdateMarker = {
  phase: 'update';
  packageId: string;
  name: string;
  outcome: UpdateOutcome;
  exitCode: number | null;
  programs: string[];
};

const OUTCOMES = new Set<UpdateOutcome>(['updated', 'up_to_date', 'blocked', 'failed']);

function stringList(value: unknown): string[] {
  // PowerShell serializes a one-element array as a bare string in some versions.
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return list.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.slice(0, 200));
}

/** Parse the marker lines out of a script's stdout; unknown or malformed lines are ignored. */
export function parseMarkers(stdout: string | null | undefined): { detect: DetectMarker[]; update: UpdateMarker[] } {
  const detect: DetectMarker[] = [];
  const update: UpdateMarker[] = [];
  for (const line of (stdout ?? '').split(/\r?\n/)) {
    const at = line.indexOf(`${MARKER} `);
    if (at === -1) continue;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(line.slice(at + MARKER.length + 1)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!data || typeof data !== 'object' || typeof data.packageId !== 'string') continue;
    if (data.phase === 'detect') {
      detect.push({ phase: 'detect', packageId: data.packageId, programs: stringList(data.programs) });
    } else if (data.phase === 'update' && OUTCOMES.has(data.outcome as UpdateOutcome)) {
      update.push({
        phase: 'update',
        packageId: data.packageId,
        name: typeof data.name === 'string' ? data.name : data.packageId,
        outcome: data.outcome as UpdateOutcome,
        exitCode: typeof data.exitCode === 'number' ? data.exitCode : null,
        programs: stringList(data.programs),
      });
    }
  }
  return { detect, update };
}

// fork: 'awaiting_user' = a software_update_gate is asking the signed-in user (until its deadline).
export type UpdateState = 'queued' | 'running' | 'awaiting_user' | 'succeeded' | 'up_to_date' | 'blocked' | 'failed';

export const GATE_COMMAND_TYPE = 'software_update_gate';
export const GATE_CANCEL_COMMAND_TYPE = 'software_update_gate_cancel';

/**
 * The packages stored on a software_update_gate row (`folder` is server-only; the
 * agent ignores it). Entries that are not well-formed are dropped; the update
 * script builder re-validates ids and folders before embedding them.
 */
export function gatePackagesFrom(payload: unknown): GuardedPackage[] {
  const list = (payload as Record<string, unknown> | null)?.packages;
  if (!Array.isArray(list)) return [];
  const out: GuardedPackage[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.packageId !== 'string' || typeof e.name !== 'string') continue;
    out.push({ packageId: e.packageId, name: e.name, folder: typeof e.folder === 'string' ? e.folder : null });
  }
  return out;
}

export interface PackageUpdateStatus {
  packageId: string;
  name: string;
  state: UpdateState;
  /** One-line reason for 'failed'; null otherwise. */
  message: string | null;
  /** Programs that held the package's files ('blocked', or a 'failed' in-use). */
  programs: string[];
  commandId: string;
  updatedAt: string;
  /** 'awaiting_user' only: when the update runs at the latest (ISO-8601). */
  deadlineAt?: string;
  /** A gate-triggered run: why the gate let it run (close_now, idle, deadline, nobody_signed_in, agent_unsupported). */
  via?: string;
}

/** An update command row as read from device_commands (software_update or the guarded script). */
export interface UpdateCommandRow {
  id: string;
  type: string;
  status: string;
  createdAt: Date | string;
  completedAt: Date | string | null;
  payload: unknown;
  result: unknown;
}

const iso = (value: Date | string | null) => (value instanceof Date ? value.toISOString() : value ?? '');

function commandPhase(status: string): 'queued' | 'running' | 'done' | 'failed' {
  if (status === 'pending' || status === 'queued') return 'queued';
  if (status === 'completed') return 'done';
  if (status === 'sent' || status === 'running' || status === 'executing' || status === 'claimed') return 'running';
  return 'failed'; // failed, timeout, cancelled, expired, ...
}

/**
 * Latest update status per package (by winget id) from a device's recent update
 * commands, newest first. A guarded script reports every package in its batch:
 * queued/running from its header while it runs, then its per-package markers.
 */
export function deriveUpdateStatuses(rowsNewestFirst: UpdateCommandRow[]): PackageUpdateStatus[] {
  const byPackage = new Map<string, PackageUpdateStatus>();
  const put = (s: PackageUpdateStatus) => {
    const key = s.packageId.toLowerCase();
    if (!byPackage.has(key)) byPackage.set(key, s);
  };
  // Gates a technician cancelled (a cancel is always newer than its gate).
  const cancelledGates = new Set<string>();
  for (const row of rowsNewestFirst) {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    const result = (row.result ?? {}) as Record<string, unknown>;
    const phase = commandPhase(row.status);
    const updatedAt = iso(row.completedAt ?? row.createdAt);
    const errorText = [result.error, result.stderr, result.stdout].find((v) => typeof v === 'string' && v.trim()) as string | undefined;

    if (row.type === GATE_CANCEL_COMMAND_TYPE) {
      if (typeof payload.gateCommandId === 'string') cancelledGates.add(payload.gateCommandId.toLowerCase());
      continue;
    }
    if (row.type === GATE_COMMAND_TYPE) {
      // Cancelled, answered (the update script it triggered is newer and takes
      // over) or refused by an old agent (the fallback script takes over): no line.
      if (cancelledGates.has(row.id.toLowerCase()) || phase === 'done' || row.status === 'cancelled') continue;
      if (phase === 'failed' && typeof result.error === 'string' && /unknown command type/i.test(result.error)) continue;
      const deadlineAt = typeof payload.deadlineAt === 'string' ? payload.deadlineAt : undefined;
      for (const pkg of gatePackagesFrom(payload)) {
        const base = { packageId: pkg.packageId, name: pkg.name, programs: [] as string[], commandId: row.id, updatedAt };
        if (phase === 'queued' || phase === 'running') {
          put({ ...base, state: 'awaiting_user', message: null, ...(deadlineAt ? { deadlineAt } : {}) });
        } else {
          put({ ...base, state: 'failed', message: summarizeUpdateError(errorText ?? 'The device did not answer the update prompt') });
        }
      }
      continue;
    }

    if (row.type === 'software_update') {
      const packageId = typeof payload.packageId === 'string' ? payload.packageId : null;
      if (!packageId) continue;
      const name = typeof payload.displayName === 'string' ? payload.displayName : String(payload.name ?? packageId);
      const state: UpdateState = phase === 'done' ? 'succeeded' : phase;
      put({
        packageId, name, state,
        message: state === 'failed' ? summarizeUpdateError(errorText) : null,
        programs: [], commandId: row.id, updatedAt,
      });
      continue;
    }

    // Guarded script: the batch from its header, outcomes from its markers.
    const listed = parsePackagesHeader(typeof payload.content === 'string' ? payload.content : null);
    const markers = parseMarkers(typeof result.stdout === 'string' ? result.stdout : null).update;
    const outcomeById = new Map(markers.map((m) => [m.packageId.toLowerCase(), m]));
    const packages = listed.length > 0 ? listed : markers.map((m) => ({ packageId: m.packageId, name: m.name }));
    const gateReason = parseGateHeader(typeof payload.content === 'string' ? payload.content : null)?.reason;
    const via = gateReason ? { via: gateReason } : {};
    for (const pkg of packages) {
      const marker = outcomeById.get(pkg.packageId.toLowerCase());
      if (phase === 'queued' || phase === 'running') {
        put({ ...pkg, state: phase, message: null, programs: [], commandId: row.id, updatedAt, ...via });
      } else if (marker) {
        const state: UpdateState = marker.outcome === 'updated' ? 'succeeded' : marker.outcome;
        put({
          ...pkg,
          state,
          message: state === 'failed'
            ? (marker.programs.length > 0 ? 'Files are in use by another program' : `The update failed (exit ${marker.exitCode ?? '?'})`)
            : null,
          programs: marker.programs,
          commandId: row.id,
          updatedAt,
          ...via,
        });
      } else {
        // The script ended without reporting this package (timeout, crash).
        put({ ...pkg, state: 'failed', message: summarizeUpdateError(errorText), programs: [], commandId: row.id, updatedAt, ...via });
      }
    }
  }
  return [...byPackage.values()];
}

/** The message shown to the person signed in to the device. */
export function buildUserNotification(
  names: string[],
  blockers: Array<{ name: string; programs: string[] }>,
  mode: UpdateMode
): { title: string; body: string } {
  const list = (items: string[]) => items.join(', ');
  const programs = [...new Set(blockers.flatMap((b) => b.programs))];
  const blocked = blockers.map((b) => b.name);
  let body = `Your IT team is updating ${list(names)}.`;
  if (programs.length > 0) {
    body += mode === 'force'
      ? ` These programs will be closed so the update can finish: ${list(programs)}. Save your work now.`
      : ` Please save your work and close ${list(programs)} so ${list(blocked)} can update. The update continues on its own once they are closed.`;
  }
  return { title: 'Software updates', body: body.slice(0, 2000) };
}
