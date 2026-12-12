# HANDOVER: where things stand

Update at the end of every working session. Detailed per-session hand-overs with infra details: `internal/`.

_Last updated: 2026-12-12._

## Live / current state
- Dev VM runs branch `fork-dev`, natively (systemd breeze-api/web/portal; Docker only for postgres/redis/mailpit).
- Since 2026-12-12 the VM serves self-built agents: `BINARY_SOURCE=local`, binaries in `~/breeze-binaries/`,
  `BREEZE_VERSION` = fork agent version (0.132.102). Deploy key `deploy-2026-12-12-1ebfd52d`, backed up in
  `internal/manifest-signing-key-backup/` with `APP_ENCRYPTION_KEY`.
- The test laptop updated itself 0.132.2 -> 0.132.101 -> 0.132.102 through Breeze auto-update (no manual swap).
- Win11 test VM `nd-test-bios`: network switched host-only -> NAT on 2026-12-12 so it can reach the server.

## Open items (most urgent first)
0. Test a fresh install on the Win11 VM: Add device -> Windows command -> run in the VM. Blocked 2026-12-12:
   the Devices page stayed on a blank spinner in Chrome (investigate that too). The VM must trust the dev
   Caddy root certificate (`internal/breeze-dev-caddy-root.crt`) first; production with a real certificate won't need it.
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
