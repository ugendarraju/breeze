# HANDOVER: where things stand

Update at the end of every working session. Detailed per-session hand-overs with infra details: `internal/`.

_Last updated: 2026-12-12._

## Live / current state
- Dev VM runs branch `fork-dev`, natively (systemd breeze-api/web/portal; Docker only for postgres/redis/mailpit).
- Since 2026-12-12 the VM serves self-built agents: `BINARY_SOURCE=local`, binaries in `~/breeze-binaries/`,
  `BREEZE_VERSION` = fork agent version (0.132.101). Deploy key `deploy-2026-12-12-1ebfd52d`, backed up in
  `internal/manifest-signing-key-backup/` with `APP_ENCRYPTION_KEY`.
- The test laptop updated itself from 0.132.2 to 0.132.101 through Breeze auto-update (no manual swap).

## Open items (most urgent first)
1. Breeze Assist (Tauri helper) installers are not staged: new machines can't install Breeze Assist in local mode.
   Needs fork-built helper installers stamped with the fork version.
2. New-machine installs use upstream's 0.132.0 agent MSI (staged, verified), then auto-update to the fork build.
   A fork-built MSI (and Authenticode signing, for SmartScreen/AV) is not done.
3. Production (Docker) host: deliver binaries through a fork-built binaries image, not by hand; prefer
   `AGENT_AUTO_PROMOTE=false` + explicit promote there.
4. Only windows/amd64 is built. Linux/macOS agents would need adding to publish-agent.sh (macOS also needs signing).

## Easy to get wrong
- VERSION file and BREEZE_VERSION must match, or the API falls back to upstream's GitHub release on boot.
- After an upstream merge, do not set BREEZE_VERSION to the upstream number by hand: publish a fork build instead
  (patch 101+ on the new minor, e.g. 0.133.101).
