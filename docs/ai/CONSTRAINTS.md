# CONSTRAINTS: never do these

Hard rules from the owner. When a task seems to need one, stop and ask. The repo-wide rules in the root CLAUDE.md
(tenancy/RLS, migrations, no infrastructure details in public code) apply first.

## Never touch
- The dev VM's server settings, keys or the enrolled fleet without the owner's yes.
- `manifest_signing_keys` rows on any server with enrolled agents: agents pin the first deploy key for good; a new
  or changed key means re-enrolling every machine.

## Never leak or commit
- This repo is PUBLIC: no IPs, hostnames, keys or passwords. Those live in the gitignored `internal/`.
- `agent/cmd/*/rsrc_windows_*.syso` (re-stamped per build, gitignored), `codes.txt`.

## Never run
- Never weaken agent update signature verification, and never stage a fork-signed `release-artifact-manifest.json`
  pair next to the binaries (it is stamped with the official key ID, so every agent rejects it).
- Never publish an agent version that is not higher than every version on the fleet: agents refuse downgrades.

## Dependencies
- Nothing new without the owner's yes. See DEPENDENCIES.md.
