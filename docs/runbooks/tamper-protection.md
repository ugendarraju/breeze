# Agent tamper protection (fork, v1)

Goal: no user on a managed Windows PC can close the Breeze agent. Standard users already cannot stop a SYSTEM
service and the tray app has no Quit, so v1 closes the gap for **local administrators**. Code:
`agent/internal/tamperguard`, wiring in `agent/internal/agentapp/tamper_windows.go`, API
`apps/api/src/routes/agents/tamperEvents.ts` + `services/tamperAlerts.ts` + `services/tamperProtectionGate.ts`.

## What it does (Windows only)

| Part | Effect |
|---|---|
| Service lock | DACL on `BreezeAgent` and `BreezeWatchdog`: SYSTEM full control; Administrators query, start, interrogate, read only (no stop, pause, config change, delete, WRITE_DAC, WRITE_OWNER); Interactive/Authenticated/Service users query and read. An admin's `sc stop`, `sc config`, `sc delete`, Services.msc Stop and `breeze-agent service stop/uninstall` get Access Denied. |
| Hidden Uninstall | `NoRemove=1` and `NoModify=1` on the agent MSI's Uninstall key, so Settings > Apps shows no Uninstall button. |
| Drift tick (60 s) | Re-reads both DACLs, both start types and the Uninstall values; puts back anything changed and reports it. The first apply after start-up or an MSI upgrade is quiet. |
| Reports | Unexpected service Stop (not shutdown, not a Breeze update/restart/rollback/uninstall, not the watchdog's recovery, not the Breeze Services tool), a Stop while Windows Installer runs (`msiexec /x`), the agent process killed (found by the restarted agent or by the watchdog), the watchdog found stopped, DACL / Uninstall entry / start type changed. Each batch raises one high alert "Breeze agent tampering on {hostname}" (deduped for 10 minutes while open) with what, when and the console user. |

Everything Breeze itself does runs as SYSTEM and keeps working with the lock on: self-update (detached PowerShell
`Stop-Service`), identity restart, rollback, watchdog recovery (graceful stop and terminate), the agent restarting
the watchdog, the watchdog upgrade, Breeze self-uninstall (unlocks first), MSI upgrade/uninstall (msiserver is
SYSTEM) and SCM recovery actions.

**It deters; it does not stop a determined admin.** An admin can take ownership of the service and rewrite the DACL,
kill the process (SeDebug), edit the Services registry key (applies at reboot), get SYSTEM (PsExec) or run
`msiexec /x`. Each of these is reported, not prevented. An admin can also write to `ProgramData\Breeze` (SYSTEM + Administrators): within one 60 s tick they could flip `enabled` in `tamper-protection.json`, forge an expected-stop marker before a kill, or delete the unsent event spool. A Breeze script that runs `sc stop BreezeAgent` as SYSTEM, or an MSI upgrade pushed by a technician, also raises an alert. Out of scope in v1: an uninstall code (needs a fork-built MSI
custom action), the binary's file ACL (Administrators keep full control).

## Turning it on (dev gate)

1. Find the device id (UUID on the device page).
2. On the server, add it to `BREEZE_TAMPER_PROTECTION_DEVICE_IDS` in the API env (comma-separated) and restart the
   API. The next heartbeat (within a minute) carries `tamperProtection: true`; the agent locks at once.
3. Remove the id (and restart) to turn it off: the next heartbeat carries `false` and the agent restores the
   pre-lock DACL (saved on the first lock in `ProgramData\Breeze\tamper-protection.json`) and removes
   `NoRemove`/`NoModify`. A DACL someone else changed in between is left alone.

The agent keeps the last value across restarts, so an MSI upgrade on a protected PC is re-locked at start-up without
waiting for the server.

Follow-up: replace the env list with a Configuration Policy setting (docs/agents/settings.md).

## Recovery: undo a broken lock from a Breeze script

First remove the device from `BREEZE_TAMPER_PROTECTION_DEVICE_IDS`, otherwise the agent re-locks within a minute and
reports the reset as tampering. Then run this from Breeze's script runner **as SYSTEM** (an admin cannot: the
locked DACL gives Administrators no WRITE_DAC):

```powershell
$d='D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)'
'BreezeAgent','BreezeWatchdog'|%{ sc.exe sdset $_ $d }
$i=New-Object -ComObject WindowsInstaller.Installer
'{70A57B7A-4F72-4E18-B8D3-7D2783C2C1A9}','{787838E2-1A3E-4B61-8514-75DD922A6B1B}'|%{ $i.RelatedProducts($_) }|%{
 foreach($v in 'SOFTWARE','SOFTWARE\WOW6432Node'){
  Remove-ItemProperty "HKLM:\$v\Microsoft\Windows\CurrentVersion\Uninstall\$_" -Name NoRemove,NoModify -EA SilentlyContinue } }
Remove-Item "$env:ProgramData\Breeze\tamper-protection.json" -EA SilentlyContinue
```

The two GUIDs are the agent MSI UpgradeCodes (Hosted and Self-Hosted, `agent/internal/selfuninstall/editions.go`).
Without Breeze, a technician at the PC can run the same script as SYSTEM with `psexec -s`.

## Testing notes

- `sc.exe sdshow BreezeAgent` shows the current DACL.
- Unit tests: `go test ./internal/tamperguard` (fake SCM/registry seams), `apps/api` vitest
  `services/tamperAlerts.test.ts`, `services/tamperProtectionGate.test.ts`, `routes/agents/tamperEvents.test.ts`.
