# BUGS: what went wrong, and the fix

Running ledger of faults, regressions and AI mistakes (hallucinated APIs, wrong assumptions). Newest last.

| Date | What happened | Root cause | Fix (commit) | Guard now |
|---|---|---|---|---|
| 2026-12-12 | First real publish reported "Missing or unpromoted: agent" although all rows were registered and promoted (AI mistake) | install-agent-build.sh concatenated a boolean into text, which psql prints as `true`, while the check expected `t` | query maps `is_latest` to `t`/`f` explicitly | the script's own row check |
| 2026-12-12 | Local mode: MSI installer link returns 503 "MSI not available" | installerBuilder needs upstream's signed manifest pair next to the binaries; staging it there makes binarySync reject the fork exes | open | HANDOVER item 0 |
| 2026-12-12 | 3rd-party patch scan finds no winget upgrades on a fresh Win11 VM (7-Zip 23.01 shows "No update available") | unknown: winget as SYSTEM, machine scope returns nothing while admin winget lists 9 | open | HANDOVER item 0 |
