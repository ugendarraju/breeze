# DIFFS: what was released, and when

Git records commits; this records which commit went live, when, and who approved it.

| When | Where | Commit | What it brought | Approved by |
|---|---|---|---|---|
| 2026-12-12 | dev VM (agents) | c32178e66e (agent code) | Fork agent 0.132.101 (agent, user-helper, watchdog, backup, windows/amd64), first build through Breeze auto-update; includes the 0.132.2/0.132.3 installer-hang fixes | owner |
| 2026-12-12 | dev VM (agents) | 675749416a (scripts) | Fork agent 0.132.102: same agent code; proved the script fixes (row check, CR stripping) | owner |
| 2026-12-13 | dev VM (agents + API) | 9e9eea7a01, 14f54162a1 | Fork agent 0.132.103: winget parser handles console-less spinner output (3rd-party scan found 0 upgrades). API redeployed: Software-tab Update matches display names that embed the installed version | owner |
| 2026-12-13 | dev VM (API) | 4bb385b29f, 19608822c8, 9fa94c18b8, 7434f8de73, 645308576d | Software-tab guarded updates: whole-app close, 32-bit holder detection, ProgramData hook folders, close the launcher that relaunches a blocker, re-check after a failed install; restart notice to the user once all updates on the device finished | owner |
| 2026-12-13 | dev VM (API) | 2e3d177702 | Tray: "Send a request" hidden; "Open Support Ticket" is the one way to ask for help | owner |
| 2026-12-13 | dev VM (API + env) | d4e98f28a6 | Update prompt wave 1 API/web (Ask user & update, software_update_gate), tamper protection API (heartbeat flag, tamper events + alerts), Assist work-log ticket, Assist create/remove_network_share tools. `BREEZE_TAMPER_PROTECTION_DEVICE_IDS` set to PC-01 only. The matching agent build (0.132.104) is NOT published yet | owner ("Im away from my desk. So you have to handle everything") |
