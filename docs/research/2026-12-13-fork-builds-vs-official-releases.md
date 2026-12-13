# Two ways forward: our own agent builds vs. the official Breeze releases

_Written 2026-12-13 (night) for the owner to read the next day. Nothing in here has been done yet; every step that
downloads, installs or publishes to all devices waits for the owner's OK._

## Where things stand tonight

- Server (dev VM) runs fork-dev with: tray menu cleanup, "Ask user & update" (update prompt wave 1), Assist work-log
  tickets, Assist network-share tools, tamper protection (server side).
- Agent 0.132.104 (our build) is on PC-01 and the laptop.
- Tamper protection is on for PC-01 only. Tested tonight as an elevated admin on PC-01: `sc stop`, `Stop-Service`,
  `sc config start= disabled` and `sc delete` were all "Access is denied"; both services stayed running.
- Three things the owner asked for are **not** working yet:
  1. **Breeze icon by the clock on PC-01** (and any new PC): missing.
  2. **MSI download** ("Download Installer" / "Generate Link"): still answers "MSI not available".
  3. **Tamper protection on for every device by default**: today it is a per-device list on the server.

## Why each one is broken (short)

**Tray icon.** The icon belongs to a separate app, Breeze Assist (`apps/helper`, built with Rust/Tauri). Our server
only publishes the agent programs, never Assist, so it has nothing to offer. PC-01's agent log says so: "breeze
assist enabled but not installed; waiting for the server to offer a helper version". The laptop has Assist 0.132.0
left over from its original install. Two more catches even once we serve it:
- the server registers Assist at the agent's version (0.132.104), and the agent refuses an installed Assist whose
  version differs (`agent/internal/helper/manager.go:1133`), so the official 0.132.0 MSI would fail that check
  unless the server registers it at its real version (`apps/api/src/services/binarySync.ts:1905`);
- Windows 11 hides new tray icons in the overflow (^) by default, and nothing in Breeze promotes the icon.

**MSI.** The MSI download only serves a file listed in Breeze's official signed release manifest
(`apps/api/src/services/installerBuilder.ts:729`). Our agent exes are not in that manifest, and putting the manifest
next to them makes the server reject our exes. Our publish script never builds an MSI, and this PC has no MSI
toolkit (.NET SDK + WiX are not installed).

**Tamper default.** The server decides on every heartbeat (`heartbeat.ts:3558`), and the agent obeys "off" too, so a
setting baked into the MSI would be undone on the first check-in. "On for everyone" has to be a server setting.

## Option 1: keep our own agent builds (fix what's missing)

What we'd do, in this order:

1. **Assist from the official release, served by our server** (fixes the icon on every PC).
   - Download 3 files from one official Breeze GitHub release: `breeze-helper-windows.msi`,
     `release-artifact-manifest.json`, `release-artifact-manifest.json.ed25519`. Put them in their own folder on the
     server (never next to our agent files).
   - Small server change: register Assist at the version in that manifest, not at our agent's version. Tests.
   - Result: every Windows PC installs Assist on its next check-in (about a minute). Signed by the Breeze project,
     so Windows and antivirus treat it well.
   - Small agent change (next build): the user helper marks the Breeze icon as "always show" for each user
     (`HKCU\Control Panel\NotifyIconSettings\*\IsPromoted = 1`), so it sits by the clock, not under the ^.
   - Effort: about half a day. Covers every user who signs in at the console, including brand-new accounts.
     Not covered: RDP / Remote Desktop server sessions (Breeze excludes them on purpose).
2. **Tamper protection "on by default" switch on the server.**
   - `BREEZE_TAMPER_PROTECTION_DEFAULT=on` plus an opt-out list (`..._EXCLUDE_DEVICE_IDS`) so one broken PC can be
     unlocked without unlocking all. Ships switched off; turned on only after step 3 passes.
3. **Agent 0.132.105 to prove the lock is safe for a whole fleet.**
   - Fix found by reading the code: when the watchdog updates itself it doesn't announce the stop, so each update
     would raise one false "watchdog stopped" alert (and may not restart itself; to be checked).
   - Publish to PC-01 (locked) and confirm it updates itself, survives a reboot, and that killing the agent raises
     an alert. **Self-update under the lock has never been tested yet**; if it failed with the lock on everywhere,
     every PC would be stuck on its version until someone ran the recovery script on it.
4. **Our own MSI.**
   - Install .NET SDK + WiX on this PC (needs your OK; check WiX's licence terms because the fork is meant to be sold).
   - Publish script builds `breeze-agent.msi` with each agent build; the server serves it after checking its
     checksum (new small file `forkLocalAgentMsi.ts`, behind `FORK_LOCAL_AGENT_MSI=true`).
   - Test on a fresh Windows VM: install, enrol, Assist icon, lock on, MSI upgrade, uninstall.
   - Unsigned unless we buy a code-signing certificate (a few hundred dollars a year): users see "Unknown publisher"
     / SmartScreen warnings on the MSI.
5. Only then: `BREEZE_TAMPER_PROTECTION_DEFAULT=on`.

Cost: roughly 2–3 working days, a toolchain install, possibly a certificate. Ongoing: every agent publish also builds
the MSI; Assist files must be refreshed together when we move to a newer official release.

## Option 2: go back to the official agent, MSI and Assist

What we'd do:

- Stop building our own agent. Point the server back at the official Breeze releases (`BINARY_SOURCE` not local).
  The official MSI download and Assist then work as Breeze intends, signed by the Breeze project.
- Keep all **server-side** fork work: tray menu, Ask user & update (server part), Assist work-log tickets, network
  shares, branding, tickets. These never caused the distribution problems.
- Offer our **agent** changes to the Breeze project as pull requests (tamper protection; the update-prompt agent
  part; the winget and blocker-detection fixes).

What we'd lose until upstream accepts them:
- **Tamper protection** (agent feature): none at all on official agents.
- **The on-device update prompt** ("close now / later / deadline" asked of the user). The server falls back to the
  old behaviour for agents that don't have it.
- Fork agent fixes not yet upstream (winget spinner parsing fix from 0.132.103, etc.).
- Agents never downgrade: PCs on 0.132.104 stay there until the official version number passes ours, or we reinstall
  them.

Cost: small to switch; but the two features asked for most recently (lock, update prompt) wait on upstream.

## Recommendation

**Option 1, cheap and safe parts first:**
1. Approve the 3-file Assist download: icon fixed on every PC (half a day).
2. Then 0.132.105 on PC-01 to prove self-update under the lock.
3. Then decide on the MSI toolchain + certificate, and switch tamper on for everyone.

At the same time, send the tamper-protection and update-prompt agent changes upstream as pull requests. If they are
accepted, move to Option 2 later and drop our own builds; most of the plumbing we're fixing goes away.

## Decisions needed from the owner

1. OK to download the 3 official Assist files onto the dev server? (Fixes the icon.)
2. OK to publish agent 0.132.105 (goes to every device) to test self-update under the lock on PC-01?
3. OK to install .NET SDK + WiX on this PC, and buy a code-signing certificate or accept "Unknown publisher"?
4. Tamper on for **all** devices including your laptop once the tests pass? (Recovery per PC: opt-out list on the
   server, then the SYSTEM script in `docs/runbooks/tamper-protection.md`.)
5. Option 1 or Option 2 long term?

## Not done tonight (and why)

- Tray icon on PC-01 is **not fixed**: it needs the official Assist download (decision 1). Nothing was downloaded.
- Not run: integration/RLS test suites (no Docker on this PC), `go test -race` (no gcc).
- Cleanup after your OK: delete TEMP scripts on the server ("TEMP diag - OBS file holders", "TEMP diag - hidden
  installer windows", "TEMP test - tamper lock as elevated admin (PC-01)", "TEMP diag - Breeze processes and tray
  helper").

Key files: `apps/api/src/services/binarySync.ts`, `apps/api/src/services/installerBuilder.ts`,
`apps/api/src/routes/agents/heartbeat.ts`, `apps/api/src/services/tamperProtectionGate.ts`,
`agent/internal/helper/manager.go`, `agent/cmd/breeze-watchdog/service_cmd_windows.go`, `agent/installer/breeze.wxs`,
`scripts/fork/publish-agent.sh`.
