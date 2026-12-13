import { describe, expect, it } from 'vitest';
import {
  buildDetectScript,
  buildGuardedUpdateScript,
  buildUserNotification,
  deriveUpdateStatuses,
  folderFromUninstallString,
  gatePackagesFrom,
  GRACEFUL_CLOSE_SECONDS,
  parseGateHeader,
  parseMarkers,
  parsePackagesHeader,
  summarizeUpdateError,
  resolveAppFolder,
  safeAppFolder,
  updateTimeoutSeconds,
} from './softwareGuardedUpdate';

describe('safeAppFolder', () => {
  it.each([
    ['C:\\Program Files\\obs-studio', 'C:\\Program Files\\obs-studio'],
    ['c:\\Program Files\\obs-studio\\', 'C:\\Program Files\\obs-studio'],
    ['"C:\\Program Files (x86)\\Zoom"', 'C:\\Program Files (x86)\\Zoom'],
    ['D:/Tools/Everything', 'D:\\Tools\\Everything'],
    ['C:\\Users\\sam\\AppData\\Local\\Discord', 'C:\\Users\\sam\\AppData\\Local\\Discord'],
    ['C:\\ProgramData\\Vendor\\App', 'C:\\ProgramData\\Vendor\\App'],
  ])('accepts an app-specific folder %s', (raw, expected) => {
    expect(safeAppFolder(raw)).toBe(expected);
  });

  it.each([
    'C:\\',
    'C:\\Program Files',
    'C:\\Program Files (x86)\\',
    'C:\\Program Files\\Common Files',
    'C:\\Program Files\\Common Files\\Vendor',
    'C:\\Program Files\\WindowsApps\\Some.App_1.0',
    'C:\\Windows\\System32',
    'C:\\Windows\\Something\\Deep',
    'C:\\ProgramData\\Vendor',
    'C:\\Users\\sam',
    'C:\\Users\\sam\\AppData\\Local',
    'C:\\Users\\sam\\AppData\\Local\\Programs',
    'C:\\Program Files\\..\\Windows',
    'C:\\Program Files\\a*',
    'relative\\path',
    '\\\\server\\share\\app',
    '',
    null,
  ])('refuses %s', (raw) => {
    expect(safeAppFolder(raw)).toBeNull();
  });
});

describe('folderFromUninstallString / resolveAppFolder', () => {
  it('takes the folder of a quoted or unquoted uninstaller', () => {
    expect(folderFromUninstallString('"C:\\Program Files\\obs-studio\\uninstall.exe"')).toBe('C:\\Program Files\\obs-studio');
    expect(folderFromUninstallString('C:\\Program Files\\7-Zip\\Uninstall.exe /S')).toBe('C:\\Program Files\\7-Zip');
  });

  it('ignores generic hosts like msiexec', () => {
    expect(folderFromUninstallString('MsiExec.exe /X{1234}')).toBeNull();
    expect(folderFromUninstallString('"C:\\Windows\\System32\\rundll32.exe" foo.dll,Uninstall')).toBeNull();
  });

  it('prefers InstallLocation, falls back to the uninstaller folder, refuses broad results', () => {
    expect(resolveAppFolder({ installLocation: 'C:\\Program Files\\Zoom', uninstallString: null })).toBe('C:\\Program Files\\Zoom');
    expect(resolveAppFolder({ installLocation: null, uninstallString: '"C:\\Program Files\\obs-studio\\uninstall.exe"' }))
      .toBe('C:\\Program Files\\obs-studio');
    expect(resolveAppFolder({ installLocation: '', uninstallString: '"C:\\Program Files\\uninstall.exe"' })).toBeNull();
  });
});

const OBS = { packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', folder: 'C:\\Program Files\\obs-studio' };
const ZOOM = { packageId: 'Zoom.Zoom', name: "Zoom's client", folder: null };

describe('buildDetectScript', () => {
  const script = buildDetectScript([OBS, ZOOM]);

  it('lists every package with its folder (or $null) and stops nothing', () => {
    expect(script).toContain("Id = 'OBSProject.OBSStudio'; Name = 'OBS Studio'; Dir = 'C:\\Program Files\\obs-studio'");
    expect(script).toContain("Id = 'Zoom.Zoom'; Name = 'Zoom''s client'; Dir = $null");
    expect(script).not.toContain('Stop-Process');
    expect(script).not.toContain('winget');
  });
});

describe('buildGuardedUpdateScript', () => {
  it('wait mode never stops a process and waits for blockers', () => {
    const script = buildGuardedUpdateScript([OBS], 'wait');
    expect(script).not.toContain('Stop-Process');
    expect(script).toContain('mode: wait');
    expect(script).toContain('Start-Sleep -Seconds 15');
  });

  it('force mode stops blockers before updating', () => {
    expect(buildGuardedUpdateScript([OBS], 'force')).toContain('Stop-Process -Id $t.Id -Force');
  });

  // fork: a 32-bit app (asus_framework.exe) had OBS's graphics-hook32.dll loaded;
  // Process.Modules from 64-bit PowerShell and Restart Manager both missed it.
  it('detects modules loaded by 32-bit processes too', () => {
    for (const script of [buildGuardedUpdateScript([OBS], 'wait'), buildDetectScript([OBS])]) {
      expect(script).toContain('EnumProcessModulesEx(h, mods, (uint)(IntPtr.Size * mods.Length), out needed, 0x03)');
      expect(script).toContain('[BreezeRm]::LoadsUnder($proc.Id, [string[]]$prefixes)');
    }
  });

  // fork: ASUS ArmourySocketServer relaunched asus_framework (holding OBS's hook DLL)
  // within a second of each close, so force mode never got past it.
  it('force mode also closes the launcher of a blocker that comes back, never a service or Windows', () => {
    const force = buildGuardedUpdateScript([OBS], 'force');
    // only real blockers, and only a launcher instance already seen starting a closed copy
    expect(force).toContain('foreach ($b in $blockers) {');
    expect(force).toContain('$closedLaunchers.Contains($key)');
    expect(force).toContain('$l = Get-Launcher $b.Id');
    expect(force).toContain('Get-CimInstance Win32_Service -Filter "ProcessId=$($par.ProcessId)"');
    expect(force).toContain('$par.SessionId -eq 0');
    expect(buildGuardedUpdateScript([OBS], 'wait')).not.toContain('Get-Launcher $b.Id');
  });

  it('never closes Breeze, and never every copy of a shared WebView2 runtime', () => {
    const force = buildGuardedUpdateScript([OBS], 'force');
    expect(force).toMatch(/\$protected = @\([^)]*'breeze-agent'[^)]*'Breeze Helper'[^)]*'breeze-user-helper'/);
    expect(force).toContain("$sharedRuntimes = @('msedgewebview2')");
    expect(force).toContain('Where-Object { $sharedRuntimes -notcontains $_.ProcessName }');
  });

  // fork: OBS's installer also checks %ProgramData%\\obs-studio-hook\\graphics-hook*.dll.
  it('also watches ProgramData folders named after the install folder', () => {
    const script = buildDetectScript([OBS]);
    expect(script).toContain('$prefixes += (Join-Path $env:ProgramData $leaf)');
  });

  it('on a failed install, force mode closes new blockers and retries once; wait mode reports them as blocking', () => {
    const force = buildGuardedUpdateScript([OBS], 'force');
    expect(force).toContain('for ($attempt = 1; $attempt -le 2; $attempt++)');
    expect(force).toContain('closing them and retrying once');
    const wait = buildGuardedUpdateScript([OBS], 'wait');
    expect(wait).not.toContain('retrying once');
    expect(wait).toContain("if ($after.Count -gt 0) { $outcome = 'blocked' }");
  });

  it('upgrades each exact id from the winget source only', () => {
    const script = buildGuardedUpdateScript([OBS, ZOOM], 'wait');
    expect(script).toContain('upgrade --exact --id $pkg.Id --source winget');
    expect(script).not.toMatch(/--name|msstore/);
  });

  // fork: a failed or hung installer leaves a winget log to diagnose it from.
  it('keeps a winget log per package and prints its tail on failure', () => {
    const script = buildGuardedUpdateScript([OBS], 'wait');
    expect(script).toContain("$wingetLog = Join-Path $env:SystemRoot ('Temp\\breeze-winget-' + $pkg.Id + '.log')");
    expect(script).toContain('--disable-interactivity --log $wingetLog');
    expect(script).toContain('Get-Content -LiteralPath $wingetLog -Tail 30');
  });

  // fork: --log is the installer's log; winget's own (verbose) log is tailed from its diagnostic folder.
  it('asks winget for verbose logs and tails its newest diagnostic log on failure', () => {
    const script = buildGuardedUpdateScript([OBS], 'wait');
    expect(script).toContain('--disable-interactivity --log $wingetLog --verbose-logs');
    expect(script).toContain("Join-Path $env:LOCALAPPDATA 'Packages\\Microsoft.DesktopAppInstaller_8wekyb3d8bbwe\\LocalState\\DiagOutputDir'");
    expect(script).toContain("Join-Path $env:TEMP 'WinGet\\defaultState'");
    expect(script).toContain("Join-Path $env:SystemRoot 'SystemTemp\\WinGet\\defaultState'");
    expect(script).toContain("-Filter 'WinGet-*.log'");
    expect(script).toMatch(/Write-Marker[^\n]*outcome = \$outcome[\s\S]*Write-WingetDiagTail\n/);
    // single backslashes reach PowerShell
    expect(script).not.toContain('\\\\');
  });

  // fork: winget's uninstallPrevious runs the interactive UninstallString when the entry has no
  // QuietUninstallString; Linphone's NSIS uninstaller then hung forever on the hidden desktop.
  it('gives NSIS/Inno entries without a QuietUninstallString a temporary silent one around winget', () => {
    const script = buildGuardedUpdateScript([OBS], 'wait');
    const loop = script.slice(script.indexOf('foreach ($pkg in $ordered)'));
    const set = loop.indexOf('Set-EngineQuietUninstall $pkg');
    const upgrade = loop.indexOf('& $wingetPath upgrade');
    expect(set).toBeGreaterThan(-1);
    expect(set).toBeLessThan(upgrade);
    // cleanup runs on every outcome, after winget, and only removes a value that is still ours
    expect(loop).toMatch(/try \{\n\s+try \{ Set-EngineQuietUninstall \$pkg \} catch \{[^\n]*\}\n\s+& \$wingetPath upgrade[^\n]*\n\s+\$code = \$LASTEXITCODE\n\s+\} finally \{\n\s+Restore-QuietUninstall \$quietSet\n\s+\}/);
    expect(script).toContain('if ($now -ceq $q.Value) { Remove-ItemProperty -LiteralPath $q.Key -Name QuietUninstallString');
    expect(script).toContain("if (-not (Test-Path -LiteralPath $q.Key)) { continue }");
    // both registry views, matched on InstallLocation or the uninstaller's folder; no Dir, no change
    expect(script).toContain("'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'");
    expect(script).toContain("'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'");
    expect(script).toContain("if (-not ($loc -ieq $want -or $exeDir.TrimEnd('\\') -ieq $want)) { continue }");
    expect(script).toContain('if (-not $pkg.Dir) { return }');
    expect(script).toContain('if ($p.QuietUninstallString -or $p.WindowsInstaller -eq 1) { continue }');
    // NSIS is detected from its own firstheader, not guessed
    expect(script).toContain("-ceq 'NullsoftInst'");
    expect(script).toContain('-eq -559038737'); // 0xDEADBEEF as Int32
    expect(script).toContain('$pos -lt 4MB; $pos += 512');
    // NSIS: /S, then _?= last and unquoted (spaces allowed); Inno: its documented silent switches
    expect(script).toContain(`$quiet = '"' + $exe + '" /S _?=' + $exeDir + '\\'\n`);
    expect(script).not.toMatch(/_\?="/);
    expect(script).toContain(`$quiet = '"' + $exe + '" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART'`);
    expect(script).toContain("$p.'Inno Setup: App Path'");
    expect(script).toContain('Write-Output "Set a temporary $engine QuietUninstallString on');
    expect(script).not.toContain('\\\\');
  });

  it('force mode closes the whole blocking app and re-checks, up to 3 rounds', () => {
    const script = buildGuardedUpdateScript([OBS], 'force');
    expect(script).toContain('for ($round = 1; $round -le 4 -and $blockers.Count -gt 0; $round++)');
    expect(script).toContain('if ($pp -and ($paths -contains $pp)) { $targets += $p }');
    expect(script).toContain('-not $_.StartsWith($env:SystemRoot');
    expect(buildGuardedUpdateScript([OBS], 'wait')).not.toContain('$round');
  });

  it('never stops itself, its parents, or core Windows processes', () => {
    const script = buildGuardedUpdateScript([OBS], 'force');
    expect(script).toContain('$skip.Contains($proc.Id)');
    for (const name of ['csrss', 'lsass', 'svchost', 'explorer', 'winlogon']) expect(script).toContain(`'${name}'`);
  });

  it('refuses an unsafe folder, a malformed id, or no packages', () => {
    expect(() => buildGuardedUpdateScript([{ ...OBS, folder: 'C:\\Program Files' }], 'wait')).toThrow();
    expect(() => buildGuardedUpdateScript([{ ...OBS, packageId: "x'; Remove-Item C:\\ -Recurse; '" }], 'wait')).toThrow();
    expect(() => buildGuardedUpdateScript([], 'wait')).toThrow();
  });

  it('keeps the timeout within the agent cap', () => {
    expect(updateTimeoutSeconds(1)).toBe(960);
    expect(updateTimeoutSeconds(50)).toBe(3600);
  });
});

// fork: gate-triggered unattended runs ask apps to close before force-stopping them.
describe('buildGuardedUpdateScript graceful close', () => {
  const GATE_ID = '11111111-2222-4333-8444-555555555555';

  it('asks main windows to close and waits up to 60 s, only in the first round, then force-stops the rest', () => {
    const script = buildGuardedUpdateScript([OBS], 'force', { graceful: true });
    expect(GRACEFUL_CLOSE_SECONDS).toBe(60);
    expect(script).toContain('mode: force, graceful close');
    expect(script).toContain('$graceSeconds = 60');
    expect(script).toContain('function Test-Exited($p)');
    expect(script).toContain('$sent = $t.CloseMainWindow()');
    expect(script).toContain('if ($round -eq 1) {');
    // Waits only for apps that accepted the request; otherwise logs and moves on.
    expect(script).toContain('if ($asked.Count -gt 0) {');
    expect(script).toContain('no window of the blocking programs could be asked to close from this session');
    expect(script).toContain('did not close within $graceSeconds seconds; force-stopping it');
    expect(script).toContain('closed on request');
    // The graceful block runs before the unchanged Stop-Process path.
    expect(script.indexOf('CloseMainWindow()')).toBeLessThan(script.indexOf('Stop-Process -Id $t.Id -Force'));
  });

  it('keeps the force behaviour intact: launcher logic, rounds and the retry block', () => {
    const graceful = buildGuardedUpdateScript([OBS], 'force', { graceful: true });
    for (const piece of [
      'for ($round = 1; $round -le 4 -and $blockers.Count -gt 0; $round++)',
      'came back after being closed; also closing',
      'Stop-Process -Id $t.Id -Force -ErrorAction Stop',
      'closing them and retrying once...',
    ]) expect(graceful).toContain(piece);
    // Both force blocks (before the update and on retry) carry the graceful step.
    expect(graceful.split('$sent = $t.CloseMainWindow()').length - 1).toBe(2);
  });

  it('is absent from plain force and from wait mode, even when asked for', () => {
    const force = buildGuardedUpdateScript([OBS], 'force');
    expect(force).not.toContain('CloseMainWindow');
    expect(force).not.toContain('$graceSeconds');
    expect(force).toContain('Stop-Process -Id $t.Id -Force');
    const wait = buildGuardedUpdateScript([OBS], 'wait', { graceful: true });
    expect(wait).not.toContain('CloseMainWindow');
    expect(wait).not.toContain('Stop-Process');
    expect(wait).not.toContain('graceful close');
  });

  it('names the gate it answers in a header line and refuses a malformed gate id', () => {
    const script = buildGuardedUpdateScript([OBS], 'force', { graceful: true, gateCommandId: GATE_ID });
    expect(script).toContain(`# BREEZE_GATE ${GATE_ID}`);
    expect(parsePackagesHeader(script)).toEqual([{ packageId: OBS.packageId, name: OBS.name }]);
    expect(() => buildGuardedUpdateScript([OBS], 'force', { gateCommandId: "x'; Stop-Computer; '" })).toThrow();
  });

  it('carries the gate reason (an enum) in the header, and refuses anything else there', () => {
    const script = buildGuardedUpdateScript([OBS], 'wait', { gateCommandId: GATE_ID, gateReason: 'agent_unsupported' });
    expect(script).toContain(`# BREEZE_GATE ${GATE_ID} agent_unsupported`);
    expect(parseGateHeader(script)).toEqual({ gateCommandId: GATE_ID, reason: 'agent_unsupported' });
    expect(parseGateHeader(buildGuardedUpdateScript([OBS], 'force', { gateCommandId: GATE_ID }))).toEqual({ gateCommandId: GATE_ID, reason: null });
    expect(parseGateHeader(buildGuardedUpdateScript([OBS], 'wait'))).toBeNull();
    expect(() => buildGuardedUpdateScript([OBS], 'wait', { gateCommandId: GATE_ID, gateReason: 'idle; rm' })).toThrow();
  });

  it('marks the statuses of a gate-triggered run with the reason it ran', () => {
    const content = buildGuardedUpdateScript([OBS], 'wait', { gateCommandId: GATE_ID, gateReason: 'agent_unsupported' });
    const statuses = deriveUpdateStatuses([{ id: 's', type: 'script', status: 'sent', createdAt: '2026-11-15T06:00:00Z', completedAt: null, payload: { scriptId: 'software_update_guarded', content }, result: null }]);
    expect(statuses).toEqual([expect.objectContaining({ packageId: OBS.packageId, state: 'running', via: 'agent_unsupported' })]);
  });
});

describe('parseMarkers', () => {
  it('reads detect and update markers and ignores everything else', () => {
    const stdout = [
      'Updating OBS Studio (OBSProject.OBSStudio)...',
      'BREEZE_SOFTWARE_UPDATE {"phase":"detect","packageId":"OBSProject.OBSStudio","programs":["Google Chrome","Opera Internet Browser"]}',
      'BREEZE_SOFTWARE_UPDATE {"phase":"detect","packageId":"Zoom.Zoom","programs":[]}',
      'BREEZE_SOFTWARE_UPDATE {"phase":"update","packageId":"OBSProject.OBSStudio","name":"OBS Studio","outcome":"blocked","exitCode":null,"programs":"Google Chrome"}',
      'BREEZE_SOFTWARE_UPDATE {"phase":"update","packageId":"Zoom.Zoom","name":"Zoom","outcome":"updated","exitCode":0,"programs":[]}',
      'BREEZE_SOFTWARE_UPDATE not json',
      'BREEZE_SOFTWARE_UPDATE {"phase":"update","packageId":"X","outcome":"exploded"}',
    ].join('\r\n');
    const { detect, update } = parseMarkers(stdout);
    expect(detect).toEqual([
      { phase: 'detect', packageId: 'OBSProject.OBSStudio', programs: ['Google Chrome', 'Opera Internet Browser'] },
      { phase: 'detect', packageId: 'Zoom.Zoom', programs: [] },
    ]);
    expect(update).toEqual([
      { phase: 'update', packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', outcome: 'blocked', exitCode: null, programs: ['Google Chrome'] },
      { phase: 'update', packageId: 'Zoom.Zoom', name: 'Zoom', outcome: 'updated', exitCode: 0, programs: [] },
    ]);
  });

  it('handles empty output', () => {
    expect(parseMarkers(undefined)).toEqual({ detect: [], update: [] });
  });
});

describe('summarizeUpdateError', () => {
  it('names the known installer and winget failures', () => {
    expect(summarizeUpdateError('...Files modified by the installer are currently in use by a different application. ...\nInstaller failed with exit code: 6)'))
      .toBe('Files are in use by another program, installer exit code 6');
    expect(summarizeUpdateError('The `msstore` source requires that you view the following agreements before using.'))
      .toBe('The Microsoft Store source needs interactive acceptance');
    expect(summarizeUpdateError('failed: exit status 0x8a150014 (No installed package found matching input criteria.)'))
      .toBe('winget could not find the installed package');
  });

  // fork: the agent's hang watcher names the dialog an installer was waiting on.
  it('returns the hidden-window sentence verbatim, before any other rule', () => {
    const hang = "Linphone-6.2.5-win64.exe is waiting for input on a hidden window: 'Linphone Setup: Linphone is running. Close it first / Don't ask again' [buttons: Retry, Cancel]";
    expect(summarizeUpdateError(hang)).toBe(hang.slice(0, 200));
    expect(summarizeUpdateError(`Installer failed with exit code: 6\n${hang}`)).toBe(hang.slice(0, 200));
    expect(summarizeUpdateError(
      "failed to update \"7-Zip\" after 1 attempt(s): winget [upgrade]: Un.exe is waiting for input on a hidden window: '7-Zip: Uninstall from:' (out)",
    )).toBe("Un.exe is waiting for input on a hidden window: '7-Zip: Uninstall from:' (out)");
    expect(summarizeUpdateError(`x.exe is waiting for input on a hidden window: '${'a'.repeat(400)}'`)).toHaveLength(200);
  });

  // Installer file names often contain spaces; the whole name is kept.
  it('keeps an exe name with spaces in the hidden-window sentence', () => {
    const hang = "Firefox Setup 133.0.exe is waiting for input on a hidden window: 'x'";
    expect(summarizeUpdateError(hang)).toBe(hang);
    expect(summarizeUpdateError(`failed to update "Firefox" after 1 attempt(s): winget [upgrade]: ${hang}`)).toBe(hang);
    expect(summarizeUpdateError(`Installer failed with exit code: 6\n${hang}`)).toBe(hang);
    expect(summarizeUpdateError('process 4242 is waiting for input on a hidden window: \'y\''))
      .toBe("process 4242 is waiting for input on a hidden window: 'y'");
  });

  it('falls back to the exit status, the first line, or a generic message', () => {
    expect(summarizeUpdateError('failed to update "X" after 1 attempt(s): winget.exe [upgrade]: exit status 0x8a15ffff (weird)'))
      .toBe('The update failed (exit 0x8a15ffff)');
    expect(summarizeUpdateError('something odd\nmore')).toBe('something odd');
    expect(summarizeUpdateError(undefined)).toBe('The update failed without an error message');
  });
});

describe('parsePackagesHeader', () => {
  it('reads the batch listed in an update script', () => {
    const script = buildGuardedUpdateScript([OBS, ZOOM], 'wait');
    expect(parsePackagesHeader(script)).toEqual([
      { packageId: 'OBSProject.OBSStudio', name: 'OBS Studio' },
      { packageId: 'Zoom.Zoom', name: "Zoom's client" },
    ]);
    expect(parsePackagesHeader('no header')).toEqual([]);
    expect(parsePackagesHeader('# BREEZE_PACKAGES not-json')).toEqual([]);
  });
});

describe('deriveUpdateStatuses', () => {
  const script = (status: string, stdout: string | null, id = 'cmd-s') => ({
    id, type: 'script', status, createdAt: '2026-11-15T06:00:00Z', completedAt: status === 'completed' || status === 'failed' ? '2026-11-15T06:05:00Z' : null,
    payload: { scriptId: 'software_update_guarded', content: buildGuardedUpdateScript([OBS, ZOOM], 'wait') },
    result: stdout === null ? null : { stdout },
  });

  it('shows every package in a running batch as running', () => {
    expect(deriveUpdateStatuses([script('sent', null)]).map((s) => [s.packageId, s.state])).toEqual([
      ['OBSProject.OBSStudio', 'running'],
      ['Zoom.Zoom', 'running'],
    ]);
  });

  it('turns a finished batch into per-package outcomes', () => {
    const stdout = [
      'BREEZE_SOFTWARE_UPDATE {"phase":"update","packageId":"Zoom.Zoom","name":"Zoom\'s client","outcome":"updated","exitCode":0,"programs":[]}',
      'BREEZE_SOFTWARE_UPDATE {"phase":"update","packageId":"OBSProject.OBSStudio","name":"OBS Studio","outcome":"blocked","exitCode":null,"programs":["Google Chrome"]}',
    ].join('\n');
    const statuses = deriveUpdateStatuses([script('failed', stdout)]);
    expect(statuses).toEqual([
      expect.objectContaining({ packageId: 'OBSProject.OBSStudio', state: 'blocked', programs: ['Google Chrome'] }),
      expect.objectContaining({ packageId: 'Zoom.Zoom', state: 'succeeded', message: null }),
    ]);
  });

  it('reports a package the script never reached as failed', () => {
    const statuses = deriveUpdateStatuses([{ ...script('timeout', null), result: { error: 'Command timed out after 960000ms' } }]);
    expect(statuses.every((s) => s.state === 'failed')).toBe(true);
    expect(statuses[0]!.message).toBe('Command timed out after 960000ms');
  });

  // fork: an installer stuck on a hidden dialog is stopped by the agent; the script dies before its marker.
  it('reports the hidden-window reason for packages a hung run never finished', () => {
    const hang = "Linphone-6.2.5-win64.exe is waiting for input on a hidden window: 'Linphone Setup: Close Linphone'";
    const statuses = deriveUpdateStatuses([{ ...script('failed', 'Updating OBS Studio...'), result: { error: hang, stderr: hang, stdout: 'Updating OBS Studio...' } }]);
    expect(statuses.every((s) => s.state === 'failed' && s.message === hang)).toBe(true);
  });

  it('keeps only the newest status per package and maps plain update commands', () => {
    const statuses = deriveUpdateStatuses([
      { id: 'new', type: 'software_update', status: 'pending', createdAt: '2026-11-15T07:00:00Z', completedAt: null, payload: { packageId: 'Zoom.Zoom', displayName: 'Zoom' }, result: null },
      { id: 'old', type: 'software_update', status: 'failed', createdAt: '2026-11-15T06:00:00Z', completedAt: null, payload: { packageId: 'Zoom.Zoom' }, result: { error: 'x' } },
      { id: 'noid', type: 'software_update', status: 'completed', createdAt: '2026-11-15T06:00:00Z', completedAt: null, payload: { name: 'Legacy' }, result: null },
    ]);
    expect(statuses).toEqual([expect.objectContaining({ packageId: 'Zoom.Zoom', name: 'Zoom', state: 'queued', commandId: 'new' })]);
  });

  // fork: Ask user & update.
  const gate = (status: string, over: Record<string, unknown> = {}) => ({
    id: 'gate-1', type: 'software_update_gate', status, createdAt: '2026-11-15T05:00:00Z', completedAt: null,
    payload: {
      packages: [{ packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', folder: OBS.folder }, { packageId: 'Zoom.Zoom', name: 'Zoom', folder: null }],
      programs: ['Google Chrome'], deadlineAt: '2026-11-15T13:00:00.000Z',
    },
    result: null,
    ...over,
  });

  it('shows a pending or delivered gate as awaiting the user, with its deadline', () => {
    for (const status of ['pending', 'sent']) {
      expect(deriveUpdateStatuses([gate(status)])).toEqual([
        expect.objectContaining({ packageId: 'OBSProject.OBSStudio', state: 'awaiting_user', deadlineAt: '2026-11-15T13:00:00.000Z', commandId: 'gate-1' }),
        expect.objectContaining({ packageId: 'Zoom.Zoom', state: 'awaiting_user', deadlineAt: '2026-11-15T13:00:00.000Z' }),
      ]);
    }
  });

  it('lets the update script a gate triggered take over once the gate answered', () => {
    const statuses = deriveUpdateStatuses([script('sent', null), gate('completed', { result: { stdout: '{"gate":"go","reason":"idle"}' } })]);
    expect(statuses.map((s) => [s.packageId, s.state])).toEqual([
      ['OBSProject.OBSStudio', 'running'],
      ['Zoom.Zoom', 'running'],
    ]);
    // Answered but nothing newer yet: no line from the gate itself.
    expect(deriveUpdateStatuses([gate('completed', { result: { stdout: '{"gate":"cancelled"}' } })])).toEqual([]);
  });

  it('drops a cancelled gate, a gate with a cancel request, and an old agent refusal', () => {
    expect(deriveUpdateStatuses([gate('cancelled')])).toEqual([]);
    const cancel = { id: 'c-1', type: 'software_update_gate_cancel', status: 'pending', createdAt: '2026-11-15T06:00:00Z', completedAt: null, payload: { gateCommandId: 'gate-1' }, result: null };
    expect(deriveUpdateStatuses([cancel, gate('sent')])).toEqual([]);
    expect(deriveUpdateStatuses([gate('failed', { result: { status: 'failed', error: 'unknown command type: software_update_gate' } })])).toEqual([]);
  });

  it('reports a gate the device never answered as failed', () => {
    const statuses = deriveUpdateStatuses([gate('timeout', { result: { error: 'Server-side timeout: no response from agent after 510 minutes' } })]);
    expect(statuses.every((s) => s.state === 'failed')).toBe(true);
    expect(statuses[0]!.message).toContain('Server-side timeout');
  });
});

describe('gatePackagesFrom', () => {
  it('reads well-formed packages with their server-only folder and drops the rest', () => {
    expect(gatePackagesFrom({ packages: [{ packageId: 'A.B', name: 'A', folder: 'C:\\Program Files\\A' }, { packageId: 'C.D', name: 'C' }, { name: 'no id' }, 'x'] })).toEqual([
      { packageId: 'A.B', name: 'A', folder: 'C:\\Program Files\\A' },
      { packageId: 'C.D', name: 'C', folder: null },
    ]);
    expect(gatePackagesFrom(null)).toEqual([]);
    expect(gatePackagesFrom({ packages: 'nope' })).toEqual([]);
  });
});

describe('buildUserNotification', () => {
  it('names the updates only when nothing blocks them', () => {
    expect(buildUserNotification(['OBS Studio', 'Zoom'], [], 'wait').body).toBe('Your IT team is updating OBS Studio, Zoom.');
  });

  it('combines every blocking program into one request to close them', () => {
    const { body } = buildUserNotification(
      ['OBS Studio', 'Zoom', '7-Zip'],
      [
        { name: 'OBS Studio', programs: ['Google Chrome', 'Opera Internet Browser'] },
        { name: 'Zoom', programs: ['Google Chrome', 'Zoom Meetings'] },
      ],
      'wait'
    );
    expect(body).toContain('close Google Chrome, Opera Internet Browser, Zoom Meetings so OBS Studio, Zoom can update');
    expect(body).toContain('continues on its own');
  });

  it('warns that programs will be closed in force mode', () => {
    expect(buildUserNotification(['OBS Studio'], [{ name: 'OBS Studio', programs: ['Google Chrome'] }], 'force').body)
      .toContain('These programs will be closed so the update can finish: Google Chrome');
  });
});
