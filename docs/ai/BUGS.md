# BUGS: what went wrong, and the fix

Running ledger of faults, regressions and AI mistakes (hallucinated APIs, wrong assumptions). Newest last.

| Date | What happened | Root cause | Fix (commit) | Guard now |
|---|---|---|---|---|
| 2026-12-12 | First real publish reported "Missing or unpromoted: agent" although all rows were registered and promoted (AI mistake) | install-agent-build.sh concatenated a boolean into text, which psql prints as `true`, while the check expected `t` | query maps `is_latest` to `t`/`f` explicitly | the script's own row check |
| 2026-12-12 | Local mode: MSI installer link returns 503 "MSI not available" | installerBuilder needs upstream's signed manifest pair next to the binaries; staging it there makes binarySync reject the fork exes | open | HANDOVER item 0 |
| 2026-12-12 | 3rd-party patch scan finds no winget upgrades (7-Zip 23.01 shows "No update available") | winget without a console clears its spinner with spaces + a bare CR, so the header line was "<spaces>\rName Id ..."; column offsets shifted and every row was dropped | fixed: agent 0.132.103 (9e9eea7a01) | winget_parse.go applyCarriageReturns |
| 2026-12-12 | Software tab Update stays disabled for 7-Zip even with a pending patch | installed name "7-Zip 23.01 (x64)" never equals winget's "7-Zip" by normalized name | fixed: 14f54162a1 (retry match with the row's own version removed) | longer term: match by winget id / uninstall key, see docs/research |
| 2026-12-13 | Device Software tab shows a stale (cached) list after an update/uninstall until a hard reload | unknown (browser or client cache) | open | seen on PC-01 |
