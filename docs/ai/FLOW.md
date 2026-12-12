# FLOW: how data moves

## 1. Main user journey
unknown (to fill: technician signs in, manages devices; devices run the Go agent and heartbeat to the API).

## 2. Sign-in and permissions
unknown (see root CLAUDE.md: partner -> org -> site -> device group -> device, RLS on every tenant table).

## 3. Deploy
Server: push to `fork-dev`, then `~/redeploy.sh` on the VM (pull, build, restart services).

Fork agent (Windows):
```
scripts/fork/publish-agent.sh <X.Y.Z>          (technician PC)
  go-winres re-stamp .syso -> build-edition.sh self-host x4 -> dist/fork-agent/<v>/ + VERSION + SHA256SUMS
  scp -> server ~/breeze-binaries/incoming-<v>/ -> install-agent-build.sh
install-agent-build.sh                          (server)
  sha256 check -> refuse non-newer -> keep previous in breeze-binaries/previous/<old>/
  -> swap into AGENT_BINARY_DIR -> VERSION file + BREEZE_VERSION = <v> -> restart breeze-api
  -> binarySync registers agent/user-helper/watchdog/backup, signs manifests with the deploy key
  -> check rows are promoted and signed deploy-*
agents (every heartbeat)
  pin deploy key (first time only) -> upgradeTo <v> (org update policy and version pins apply)
  -> verify signed manifest + SHA-256 -> replace binary -> restart
```

## 4. Outside services (what leaves the system)
| Service | What is sent | When |
|---|---|---|
| GitHub (LanternOps/breeze releases) | nothing; the server downloads only if local binaries are missing or VERSION != BREEZE_VERSION | API boot fallback |
