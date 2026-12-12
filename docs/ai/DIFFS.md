# DIFFS: what was released, and when

Git records commits; this records which commit went live, when, and who approved it.

| When | Where | Commit | What it brought | Approved by |
|---|---|---|---|---|
| 2026-12-12 | dev VM (agents) | c32178e66e (agent code) | Fork agent 0.132.101 (agent, user-helper, watchdog, backup, windows/amd64), first build through Breeze auto-update; includes the 0.132.2/0.132.3 installer-hang fixes | owner |
| 2026-12-12 | dev VM (agents) | 675749416a (scripts) | Fork agent 0.132.102: same agent code; proved the script fixes (row check, CR stripping) | owner |
| 2026-12-13 | dev VM (agents + API) | 9e9eea7a01, 14f54162a1 | Fork agent 0.132.103: winget parser handles console-less spinner output (3rd-party scan found 0 upgrades). API redeployed: Software-tab Update matches display names that embed the installed version | owner |
