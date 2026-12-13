# DECISIONS: why things are the way they are

Newest last. One row per real choice (library, pattern, product rule).

| Date | Decision | Why | By |
|---|---|---|---|
| 2026-12-12 | Fork agents reach the fleet through upstream's `BINARY_SOURCE=local` mode: the server signs update manifests with its per-deployment Ed25519 key, agents pin it from the heartbeat. No fork release key, no fork GitHub release repo, no change to the agent's embedded key. | Same agent-side trust as a BYO GitHub repo (the server re-signs either way), zero agent/server code changes, and it closed an open TOFU window (empty key table). Independent review agreed (codex CLI not available). | owner approved |
| 2026-12-12 | Fork agent versions use the upstream minor with patch 101+ (0.132.101, ...). | Agents refuse downgrades and fork/upstream share one version space; 101+ never collides with an upstream patch release. | Claude, owner approved plan |
| 2026-12-12 | Breeze Assist helper installers are not mirrored from upstream in local mode. | Local mode registers every component under the single VERSION; an upstream helper would report a lower version and be re-offered forever. | Claude |
| 2026-12-13 | Build a shared app catalog for 3rd-party software (winget id <-> uninstall entry, installer engine, silent switches, known blockers, success/failure record, tested/allowed/blocked status), learned from every update/uninstall the agents run plus manual overrides. Order: after the end-user update prompt. Catalog shared across technicians, each technician's outcomes private (tenancy shape to get an independent review first). | Every app tested so far had its own quirk (7-Zip name mismatch, Linphone NSIS uninstaller hang, OBS blocked by Chrome/camera service, exit 6); the RMM research (docs/research/third-party-patching-manageengine-meshcentral.md) shows curated catalogs + id matching are how others avoid this. | owner |
