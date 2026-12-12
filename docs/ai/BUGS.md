# BUGS: what went wrong, and the fix

Running ledger of faults, regressions and AI mistakes (hallucinated APIs, wrong assumptions). Newest last.

| Date | What happened | Root cause | Fix (commit) | Guard now |
|---|---|---|---|---|
| 2026-12-12 | First real publish reported "Missing or unpromoted: agent" although all rows were registered and promoted (AI mistake) | install-agent-build.sh concatenated a boolean into text, which psql prints as `true`, while the check expected `t` | query maps `is_latest` to `t`/`f` explicitly | the script's own row check |
