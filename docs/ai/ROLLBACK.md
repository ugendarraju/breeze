# ROLLBACK: safe ways back

## 1. Bad release
Server: `git revert` on fork-dev, push, `~/redeploy.sh`.

Fork agent: agents never auto-downgrade, so rolling back = publishing a NEWER version built from the good commit
(`scripts/fork/publish-agent.sh <next number>`). The previous build's exes are kept on the server in
`~/breeze-binaries/previous/<version>/`. To hold some orgs back before publishing, set an agent version pin on them.

Leave local mode (back to upstream agents): restore `~/breeze/.env.bak-before-local-mode`, restart breeze-api.
Fork agents then stay on their version until upstream releases a higher number.

## 2. Bad commit (not released)
```
git revert <sha>
git push
```
Never force-push shared branches.

## 3. Refactor went sideways (uncommitted)
```
git stash push -m "sideways <date>"
```

## 4. Data damage
Database restore: the `manifest_signing_keys` row must survive it (backup in `internal/manifest-signing-key-backup/`,
plus the matching `APP_ENCRYPTION_KEY`). Without it the server makes a new key and every agent must be re-enrolled.
