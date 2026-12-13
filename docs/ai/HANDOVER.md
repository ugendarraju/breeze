# HANDOVER: where things stand

Update at the end of every working session. Detailed per-session hand-overs with infra details: `internal/`.

_Last updated: 2026-12-13._

## Live / current state
- Dev VM runs branch `fork-dev`, natively (systemd breeze-api/web/portal; Docker only for postgres/redis/mailpit).
- Since 2026-12-12 the VM serves self-built agents: `BINARY_SOURCE=local`, binaries in `~/breeze-binaries/`,
  `BREEZE_VERSION` = fork agent version (0.132.102). Deploy key `deploy-2026-12-12-1ebfd52d`, backed up in
  `internal/manifest-signing-key-backup/` with `APP_ENCRYPTION_KEY`.
- The test laptop updated itself 0.132.2 -> 0.132.101 -> 0.132.102 through Breeze auto-update (no manual swap).
- Win11 test VM `nd-test-bios`: network switched host-only -> NAT on 2026-12-12 so it can reach the server; enrolled
  as device PC-01 (Cubestack site) with 7-Zip 23.01 installed for update tests; dev root cert trusted in it.

## Open items (most urgent first)
- 2026-12-13 (night) READ FIRST: docs/research/2026-12-13-fork-builds-vs-official-releases.md. Tray icon missing
  on PC-01 (Breeze Assist never offered by our server), MSI still 503, tamper default-on needs a server switch;
  two options + 5 owner decisions there. Nothing downloaded or published after 0.132.104.
- 2026-12-13 (late) fork-dev d4e98f28a6 = update prompt wave 1 + tamper protection + Assist work-log ticket +
  Assist network share tools, merged via `integrate/wave1`, pushed and the API redeployed on the dev VM.
  `BREEZE_TAMPER_PROTECTION_DEVICE_IDS` = PC-01 only (server .env; backup in ~/backups/env.before-tamper.*).
  Agent 0.132.104 published (owner approved) and running on PC-01 and the laptop; no false tamper alert from the update.
  PC-01 tamper lock PASSED (TEMP script run as PC-01\Admin elevated via a temporary scheduled task, because Breeze
  runAs=elevated is SYSTEM on Windows): BA rights on BreezeAgent/BreezeWatchdog = CCLCSWRPLORC; sc stop, Stop-Service,
  sc config start=disabled and sc delete all 'Access is denied'; both stayed Running/Auto; marker file present.
  Gaps seen: an admin can still write into Program Files\Breeze (v1 locks services, not files); PC-01 has no Breeze
  uninstall entry (installed by PowerShell command), so the hidden-Uninstall check needs an MSI-installed machine.
  TEMP script 'TEMP test - tamper lock as elevated admin (PC-01)' is still in the library: delete after asking.
  Next: PC-01 taskkill -> restart + alert, Ask user & update, Assist create_network_share -> work-log ticket -> remove the share), then laptop
  low-risk checks (Ask on a closed app, restart notice, tray menu, work-log ticket). Self-update under the lock
  needs a later 0.132.105. Runbook + SYSTEM recovery script: docs/runbooks/tamper-protection.md.
  Verification: API typecheck PASS, astro check PASS, Go builds (win/linux/darwin) PASS; remaining local test
  failures also fail on 2e3d177702 (CRLF/Windows host) except agentToolCatalog x3 (create_support_ticket, BUGS).
  Not run: integration/RLS suites (no Docker here), go test -race (no gcc). Research: docs/research/end-user-assist-requests.md.
- 2026-12-13 Software-tab updates on the laptop (agent 0.132.103): Linphone 6.2.4 -> 6.2.5 PASSED; OBS 32.1.1 ->
  33.0.3 PASSED with Close & update after five API fixes (see BUGS.md: a 32-bit ASUS process held OBS's ProgramData
  hook DLL and its launcher relaunched it). After an update run, the user now gets "please restart" once no update
  is pending (kind=software_update_restart). ASUS ArmourySocketServer was closed on the laptop by that run; ASUS
  starts it again at next sign-in.
  Next, in order: (a) end-user update prompt (close now / postpone until idle / deadline), design shown to the owner
  before code; (b) App catalog v1 (DECISIONS 2026-12-13), which also covers blockers that are Windows services
  (Breeze deliberately never stops services; those end as "Not updated, still open: X"); (c) remaining laptop
  tests: Git (Inno), Cloudflare WARP (MSI), .NET Desktop Runtime (Burn), then an uninstall retest; ask before
  MongoDB, PostgreSQL, WSL, Node or Python. Not covered by the guard yet: scheduled patching (install_patches) and
  plain queued updates (queuePlain). Temporary read-only script "TEMP diag - OBS file holders (read-only)" still
  exists on the dev server; delete it.
0. Win11 VM install test (2026-12-12): PASSED with the PowerShell command (Add device -> CLI Commands -> Windows).
   The VM (PC-01) enrolled on fork agent 0.132.102, pinned the deploy key at enrollment, and the agent installed the
   watchdog from our server by itself (the installer's own watchdog step 404s: it looks for a GitHub release manifest).
   The VM needed the dev Caddy root certificate imported first (production with a real certificate won't).
   FAILED: the MSI download link ("Generate Link" / Download Installer) answers 503 "MSI not available": local mode
   needs upstream's signed release-artifact-manifest pair at the binaries root, but staging it there makes binarySync
   refuse our fork exes (their checksums are not in upstream's manifest). Fix needs a small fork change (look for
   the MSI's manifest pair in its own folder) or our own MSI + manifest; decide next session.
   FIXED 2026-12-13: Software tab "Update" for 7-Zip was disabled for two reasons: (a) the agent's winget parser
   dropped every row when winget ran as SYSTEM (spinner + carriage returns shifted the columns), fixed in agent
   0.132.103; (b) name matching ("7-Zip 23.01 (x64)" vs "7-Zip"), fixed in the API (14f54162a1). After both, the scan
   on PC-01 reports 7 pending and Linphone 6.2.4 -> 6.2.5 updated from the Software tab (outcome "updated").
   Then 7-Zip 23.01 -> 26.06 updated from the Software tab, and uninstalling 7-Zip from the Software tab removed it
   (software_uninstall success, gone from disk and inventory). Small open issue: the device Software tab can show a
   cached list after an update/uninstall until a hard reload (Ctrl+Shift+R); not investigated.
   Windows Update from Breeze: WORKS. KB2267602 (Defender definitions) approved partner-wide on the dev server with the
   owner's OK, pushed to PC-01 from its Patches tab: installed, no failures, no reboot. Note the approval dialog's
   confirm step applies to ALL orgs under the partner.
   Research on how other RMMs do 3rd-party updates: docs/research/third-party-patching-manageengine-meshcentral.md.
1. Breeze Assist (Tauri helper) installers are not staged: new machines can't install Breeze Assist in local mode.
   Needs fork-built helper installers stamped with the fork version: Tauri app in `apps/helper` (Rust + MSVC
   build tools + WiX via the Tauri bundler; not installed on the technician PC yet). release.yml job "Build Helper"
   injects the version into tauri.conf.json, Cargo.toml, package.json and assist-requirements.json, then
   `tauri build` makes `breeze-helper-windows.msi`; stage it in HELPER_BINARY_DIR (defaults to the agent dir).
2. New-machine installs use upstream's 0.132.0 agent MSI (staged, verified), then auto-update to the fork build.
   A fork-built MSI (and Authenticode signing, for SmartScreen/AV) is not done.
3. Production (Docker) host: deliver binaries through a fork-built binaries image, not by hand; prefer
   `AGENT_AUTO_PROMOTE=false` + explicit promote there.
4. Linux: `publish-agent.sh <v> --with-linux` also builds linux amd64/arm64 (agent, watchdog, backup); untested,
   no Linux machine yet. macOS is not built: its updater refuses binaries without an Apple Developer ID signature
   (needs an Apple developer account + notarization).
5. Production move: follow the one-time setup in CUSTOMIZATIONS.md ("Publishing fork agent builds"), plus
   ROLLBACK.md and ENV.template.md here; on a Docker host deliver binaries via a fork-built binaries image.

## Easy to get wrong
- VERSION file and BREEZE_VERSION must match, or the API falls back to upstream's GitHub release on boot.
- After an upstream merge, do not set BREEZE_VERSION to the upstream number by hand: publish a fork build instead
  (patch 101+ on the new minor, e.g. 0.133.101).
