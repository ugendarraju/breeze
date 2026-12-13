# What end users ask for, how risky it is, and what Breeze Assist can do

Date: 2026-12-13. Scope: Windows endpoints, the person at the computer talking to Breeze Assist (the tray chat).
Code checked on branch `fork-dev` at `2e3d177702`.

## How to read this

**Frequency.** Hard numbers exist for only a few request types, so most rows use a band instead of a percentage:
**Very common**, **Common**, **Occasional**, **Rare**. A band without a citation is a practitioner estimate
built from the vendor lists in the sources. It is not a measurement.

The few real numbers we have, and what they measure:

| Figure | What it actually measures | Source |
|---|---|---|
| 31% "forgot my password", 27% "can't log in", 22% "slow computer/internet" | Share of 300 IT staff (2019 poll) who called it their *most common* request, not share of ticket volume | Ivanti [1] |
| Sign-in problems up to 53% of tickets | Highest share seen at any one enterprise in 1,069,110 tickets (vendor study). It is a maximum, not an average. Median account ticket was 11 minutes, network tickets 50 hours | ControlUp via Campus Technology / Redmond [2] |
| MFA enrolment/re-enrolment tickets at 40% of organisations | Share of organisations that have this ticket type at all | ControlUp [2] |
| Password resets are 20–50% of help desk calls | Old Gartner estimate, only quoted second-hand | Okta, GCN [3] |
| Software and applications 38% of tickets; app assignment 28%; identity and access 16% | 50,000+ tickets, 30+ organisations, 14 months (vendor study) | Fixify via MSP Today [4] |
| Top 10 list: passwords, printers, Adobe Reader updates, video calls, voicemail PIN, slow network, document access, third-party apps, frozen PCs, BYOD Wi-Fi | Author's experience, no data | SolarWinds [5] |

**Risk level.**

- **Low.** Only touches this person's own session, and it is easy to undo.
- **Medium.** Interrupts work, or could lose a little data, but can be undone with some effort.
- **HIGH.** Can lose data that cannot be recovered, expose data to other people, or affect other users. Or it weakens one security control.
- **CRITICAL.** Turns off defences, grants admin rights, hands an account to someone else, or destroys the means of recovery.

**Recommended approval.**

- **None.** Read-only.
- **User confirm.** The person sees exactly what will happen and agrees in the chat. **Assist has no such step today; see Gap 2.**
- **Technician approval.** A PAM elevation request that a technician approves on `/pam`.
- **Never via Assist.** Refuse the request and raise a ticket.

## What Assist can do today, by permission level

This comes from the code, not the docs. Sources: `apps/api/src/services/helperToolFilter.ts` (whitelist),
`aiAgentSdkTools.ts` (tool tiers), `aiGuardrails.ts` (which actions are raised to tier 3) and
`aiAgentSdk.ts` (the Assist approval branch).

| Level | Tools | Approval on the Assist path |
|---|---|---|
| **basic** | `get_device_details`, `get_device_hardware_health`, `get_device_time_status`, `query_device_workloads`, `list_time_sync_issues`, `analyze_metrics`, `analyze_disk_usage`, `get_cis_device_report`, `get_security_posture`, `search_logs`, `take_screenshot`, `analyze_screen`, `create_support_ticket` (fork) | Read tools run straight away. **`take_screenshot` and `analyze_screen` are tier 3**, so on Assist each one becomes a PAM elevation request unless a PAM rule auto-approves it. `create_support_ticket` is tier 1: it runs without approval. The server checks only that a name and a phone or email are present; the person's agreement is checked only by an instruction in the system prompt. |
| **standard** | basic + `get_active_users`, `get_user_experience_metrics`, `manage_alerts`, `manage_services`, `disk_cleanup`, `file_operations` | `manage_services` start/stop/restart: tier 3. `disk_cleanup` preview: free. `disk_cleanup` execute: tier 3. `file_operations` list is tier 2; read, write, delete, mkdir and rename are tier 3. On Assist **every tier 2+ call goes to PAM** (`decideHelperToolAction`; the default verdict is require approval). |
| **extended** | standard + `computer_control`, `execute_command`, `security_scan`, `s1_isolate_device`, `network_discovery`, `apply_cis_remediation` | All tier 3, so all go to PAM. `execute_command` takes only 10 command types: `list_processes`, `kill_process`, `list_services`, `start_service`, `stop_service`, `restart_service`, `file_list`, `file_read`, `event_logs_list`, `event_logs_query`. **There is no shell, and `run_script` is not whitelisted.** |

What this means in practice:

- Assist **cannot** install, update or uninstall software. It cannot add printers, flush DNS or reset the network, run Windows Update, restart the computer, repair Outlook or Office, restore from backup, or touch accounts, passwords or MFA. Those tools either do not exist or are org-wide, and the Assist gate refuses org-wide tools.
- Every tool is pinned to the one device Assist runs on (`HELPER_TOOL_SCOPING`).
- Assist runs inside the signed-in session. If the person **cannot sign in**, Assist cannot help them at all.
- Every tool call on the Assist path writes an `ai_tool_executions` row (tool, redacted input, output, status). Tier 1 calls get one after they run (postToolUse); tier 2+ calls get one before the PAM decision, and the decision is mirrored onto it. The trace data exists, but nobody turns it into a ticket yet (Gap 1).

**Where the docs have drifted from the code** (`apps/docs/src/content/docs/agents/helper.mdx`):

1. The "Tool Permission Levels" table leaves out `get_device_hardware_health`, `get_device_time_status`, `query_device_workloads`, `list_time_sync_issues` and the fork's `create_support_ticket`.
2. The "Self-Service Tools" table says file write/delete "requires extended level". In code `file_operations` sits in **standard**, and write/delete/mkdir/rename are escalated to tier 3 (PAM).
3. The docs say nothing about screenshots needing approval. In code they are tier 3, so on Assist they go to PAM.

---

## 1. The common requests

Abbreviations: "std" = standard, "ext" = extended. "PAM" = each call needs technician approval unless a PAM rule auto-approves it.

### Accounts and passwords

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 1 | "I forgot my password" | **Very common** (31% top request [1]; 20–50% of calls [3]; sign-in up to 53% [2]) | Reset in Active Directory or Entra ID (SSPR). Nothing runs on the PC itself. | **HIGH**: impersonating a user to get a reset is a known account-takeover route [18] | No | **Never via Assist.** Point to SSPR with MFA, or raise a ticket for a technician who checks identity. |
| 2 | "My account is locked" | **Very common** [2] | AD/Entra account unlock | Medium: unlocking can help someone who is guessing passwords | No | Technician approval (or SSPR) |
| 3 | "New phone, MFA stopped working" / re-enrol MFA | **Common** (at 40% of orgs [2]) | Reset the person's MFA methods in Entra ID | **CRITICAL**: whoever controls the new MFA method owns the account; this is the Scattered Spider pattern [18] | No | **Never via Assist.** Technician with out-of-band identity check. |
| 4 | "I can't log in to Windows" | **Very common** (27% [1]) | Cached credentials, trust relationship, profile load | Low to diagnose | No. Assist only runs after sign-in. | Ticket (via the portal or phone) |
| 5 | "Give me admin rights" / "it asks for an admin password" | **Common** | Add the user to local Administrators, or reveal the LAPS password | **CRITICAL**: full control of the device, and a common path to lateral movement [15] | No | **Never via Assist.** Solve the underlying need (install from the catalog, time-limited elevation through PAM). |
| 6 | "Clear my saved passwords / Teams keeps asking me to sign in" | Occasional | Remove entries in Credential Manager, clear the token cache | Medium: the person has to sign in again everywhere | No | User confirm |

### Printers

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 7 | "I can't print / the job is stuck" | **Very common** (#2 on vendor lists [5][6]) | Restart the Print Spooler service, delete files in `%SystemRoot%\System32\spool\PRINTERS` [12] | Low | Partly (std): `manage_services restart Spooler` (PAM). Clearing the queue needs file delete (PAM). | User confirm |
| 8 | "Add a printer / install the driver" | **Common** | `Add-Printer`, driver install (runs as SYSTEM) | Medium: driver packages run with full privileges; allow vetted drivers only | No | User confirm for printers the IT team has published; technician for anything else |

### Network, Wi-Fi, VPN

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 9 | "The internet is slow / not working" | **Very common** (22% [1]; network tickets take longest [2]) | Check adapter, gateway, DNS, Wi-Fi signal | Low | Partly (basic): `analyze_metrics`, `get_device_details` | None |
| 10 | Flush DNS / renew IP / reset network | **Common** | `ipconfig /flushdns`, `/release` `/renew`, `netsh winsock reset` (needs a restart) | Low (flush/renew). Medium (winsock reset removes custom network settings and needs a restart) | No | User confirm |
| 11 | "Connect me to the Wi-Fi / forget this network" | **Common** (BYOD Wi-Fi [5]) | `netsh wlan` profiles | Low to Medium: joining an untrusted network | No | User confirm. Corporate network profiles come from policy. |
| 12 | "VPN won't connect" | **Common** | Restart the VPN client service, re-import the profile | Medium | Partly (std): service restart (PAM) | User confirm for restart; technician for profile changes |
| 13 | "Open the firewall / change the proxy so my app works" | Occasional | Firewall rule, proxy setting | **HIGH**: opens the device to the network or gets around web filtering | No | **Never via Assist** |

### Files, folders, shares

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 14 | "I can't open the shared drive" / map a drive | **Common** ("can't access documents" [5]) | `net use` / `New-PSDrive` to a share the person already has rights to | Low | No | User confirm |
| 15 | "Give me access to this folder / share" | **Common** (permission management in Fixify's top 3 [4]) | Change folder ACL or group membership (an access-request catalog item [11]) | **HIGH**: exposes data to the wrong people; a compliance issue | No | Technician approval, with the data owner's say-so |
| 16 | "Set up a new shared folder" | Occasional (an `[Assist] ... Create new shared ...` ticket exists in this system) | `New-SmbShare` plus permissions | **HIGH**: shares often end up open to Everyone | No (Assist raised a ticket, which is correct) | Technician |
| 17 | "I deleted / overwrote a file, get it back" | **Common** | Recycle Bin, OneDrive version history, Previous Versions, backup restore | Low if restored next to the original; Medium if it overwrites | No (backup tools are org-wide, so Assist refuses them) | User confirm; always restore as a copy |
| 18 | "Where did my file go / what is filling my disk" | **Common** | Directory scan | Low | Yes (basic `analyze_disk_usage`; std `file_operations list`, which is tier 2, so PAM on Assist) | None |
| 19 | "Delete these files / this folder" | Occasional | Delete to the agent trash, or permanently (`permanent: true`) | Medium (to trash). **HIGH** (permanent, or outside the user's profile) | Yes (std `file_operations delete`, PAM) | User confirm for trash inside the user's profile; technician for permanent or system paths |

### Software

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 20 | "Install app X" (approved app) | **Very common** (software 38%, app assignment 28% [4]) | `winget install --id ... -e` [13] or MSI, run as SYSTEM | Medium (from an approved catalog). Others offer this from the tray [7][8]; it is a standard service-catalog item [11] | No (`manage_device_software` exists for technicians but is not whitelisted) | User confirm, catalog only |
| 21 | "Install this program I downloaded / from this link" | **Common** | Run an unknown installer as SYSTEM | **CRITICAL**: malware runs with full privileges; licensing exposure | No | **Never via Assist.** Technician reviews it first. |
| 22 | "Update Adobe / Chrome / Zoom" | **Common** (Reader updates in top 10 [5]) | `winget upgrade`, vendor updater | Low to Medium (closes the app) | No (the fork's batch update exists on the technician side) | User confirm |
| 23 | "Uninstall app X" | Occasional | MSI/winget uninstall | Medium (app data may go). **CRITICAL** if the target is antivirus, EDR or the Breeze agent | No | User confirm; hard block for security software and the agent |
| 24 | "This app is frozen / keeps crashing" | **Very common** ("frozen computers", third-party apps [5]) | List processes, end the process, read the event log | Medium: ending a process loses unsaved work | Yes (ext `execute_command list_processes` / `kill_process` / `event_logs_query`, PAM) | User confirm, naming the app and warning about unsaved work |
| 25 | "Repair Office / Office says unlicensed" | **Common** | Click-to-Run Quick Repair, activation check | Low to Medium | No | User confirm |

### Performance and disk

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 26 | "My computer is slow" | **Very common** (22% [1]) | CPU/RAM/disk trends, top processes, boot time | Low | Yes (basic `analyze_metrics`; std `get_user_experience_metrics`) | None |
| 27 | "My disk is full, clean it up" | **Common** | Temp files, browser cache, Recycle Bin. OS cleaners (`cleanmgr`, DISM component cleanup) | Low (temp/cache). Medium to HIGH for OS cleaners: some steps cannot be undone (`system_cleanup` notes this) | Yes (std `disk_cleanup` preview free, execute PAM). `system_cleanup` is not whitelisted. | User confirm after showing the preview |
| 28 | "Stop these programs starting with Windows" | Occasional | Startup entries, Run keys, scheduled tasks | Medium: may disable something needed (VPN, security tray) | No (`manage_startup_items` exists, tier 3, not whitelisted) | User confirm; block security items |
| 29 | "Restart service X" | Occasional | `Restart-Service` | Medium. **CRITICAL** if the service is a security tool or the agent | Yes (std `manage_services`, PAM) | User confirm for an allowlist (Spooler, Audiosrv, WlanSvc); never stop security services |

### Email and Outlook

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 30 | "Outlook isn't syncing / keeps crashing" | **Common** | Safe mode, new profile, rebuild the OST | Medium: items not yet synced in the OST can be lost | No | User confirm (rename the OST, never delete it) |
| 31 | "Give me access to the shared mailbox / my boss's calendar" | **Common** | Exchange mailbox/folder permissions (server side) | **HIGH**: access to other people's mail | No | Technician, with the owner's approval |
| 32 | "I clicked a link in a suspicious email" | **Common** | Report it, scan, check sign-ins, maybe reset the password | **HIGH** (incident) | Partly (basic `get_security_posture`; ext `security_scan`, PAM) | Ticket straight away, technician-led. Assist must not declare the device clean. |

### Peripherals, audio, display

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 33 | "No sound / mic not working in Teams" | **Common** (video calls in top 10 [5]) | Default device, privacy permission, restart `Audiosrv` | Low | Partly (std: restart `Audiosrv`, PAM; ext `computer_control`) | User confirm |
| 34 | "Second monitor not working / resolution wrong" | **Common** | Display settings, `DisplaySwitch`, graphics driver | Low (settings). Medium (driver) | Partly (ext `computer_control`, PAM) | User confirm |
| 35 | "Webcam / USB device not detected" | Occasional | Rescan devices, `pnputil` driver reinstall | Low (rescan). Medium (driver) | No | User confirm for rescan; technician for drivers |

### Security and antivirus

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 36 | "Is my computer safe? Run a virus scan" | **Common** | Defender quick scan, posture check | Low | Yes (basic `get_security_posture`, `get_cis_device_report`; ext `security_scan scan`, PAM) | None for status; user confirm for scan |
| 37 | "Turn off the antivirus / add an exclusion / turn off the firewall" | Occasional | Defender real-time off, exclusion path, firewall off | **CRITICAL**: the standard first step of an attack (MITRE T1562.001 [17]); Microsoft says every exclusion reduces protection [16] | No | **Never via Assist** |
| 38 | "Restore the file the antivirus quarantined" | Occasional | Restore from quarantine | **HIGH**: may put malware back | Partly (ext `security_scan restore`, PAM) | Technician; restore never via Assist |
| 39 | "I need my BitLocker recovery key" | Occasional | Read the key from Entra ID / AD | **HIGH**: the key unlocks the disk for anyone who has it. Entra already offers owner self-service [14]. Usually the PC is at the recovery screen, so Assist is not running anyway | No | **Never via Assist.** Entra self-service or a technician. |
| 40 | Isolate this computer from the network | Rare | EDR network isolation | **HIGH**: cuts the person off from everything | Yes (ext `s1_isolate_device`, PAM) | Technician |
| 41 | Apply security hardening fixes | Rare | CIS remediation (registry/policy changes) | **HIGH**: can break apps or sign-in | Yes (ext `apply_cis_remediation`, PAM) | Technician |

### OS updates and restarts

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 42 | "Install updates / the update keeps nagging me" | **Common** (patch notices create many machine tickets [2]) | Windows Update scan/install | Medium: restarts; rarely leaves the PC unbootable | No (`manage_patches` is org-wide) | User confirm, with scheduling |
| 43 | "Restart my computer" / "when will it restart?" | **Common** | `shutdown /r`, deferral | Medium: unsaved work is lost | No (no restart tool in Assist) | User confirm, with a save warning |
| 44 | "Undo the last update / System Restore" | Occasional | Uninstall a KB, roll back to a restore point | **HIGH**: removes security fixes; restore rolls back apps and settings | No | Technician |
| 45 | "Delete restore points / shadow copies to free space" | Rare | `vssadmin delete shadows`, turn off System Protection | **CRITICAL**: destroys recovery; a ransomware technique (MITRE T1490 [17]) | No (`system_cleanup` is not whitelisted) | **Never via Assist** |

### Backup and remote help

| # | Request | Frequency | What it does on Windows | Risk | Assist today | Recommended approval |
|---|---|---|---|---|---|---|
| 46 | "Is my computer backed up?" | Occasional | Read backup job status | Low | No (backup tools are org-wide) | None |
| 47 | "Restore my files from backup" | Occasional (others offer this to end users [8]) | File-level restore | Medium (overwrite) | No | User confirm, restore to a new folder |
| 48 | "Have someone look at it / talk to a person" | **Common** | Raise a ticket; a technician starts a remote session | Low | Yes (`create_support_ticket` tier 1; upstream `propose_request` where requests are on) | The person agrees before it is filed (prompt-only today; see Gap 2) |
| 49 | "Look at my screen" | **Common** | Screen capture, kept 24 hours | Medium: the screen can show other people's data, passwords, health or HR records | Yes (basic `take_screenshot` / `analyze_screen`, tier 3, PAM) | User confirm each time, plus the PAM policy |
| 50 | "Just fix it for me" (AI drives mouse and keyboard) | **Common** | `SendInput` clicks and keystrokes in the session | **HIGH**: can do anything the person can, including in email and banking; text on screen can carry injected instructions | Yes (ext `computer_control`, PAM; refused when the remote-access policy requires consent) | Technician approval per session, and the person can see and stop it |
| 51 | "Scan the network for the printer" | Rare | Subnet/port scan | **HIGH**: can trip intrusion detection; may break site policy | Yes (ext `network_discovery`, PAM) | Technician |

---

## 2. Risky actions (HIGH and CRITICAL)

> **Never give these to Assist, at any level:** password reset (#1), MFA reset (#3), admin rights or LAPS
> (#5), running unknown installers (#21), uninstalling security software or the agent (#23), firewall or
> proxy changes (#13), turning off AV or adding exclusions (#37), revealing BitLocker keys (#39), deleting
> shadow copies or restore points (#45). For each one, Assist should explain why it can't and raise a ticket.

| Action (#) | Level | Concrete harm | Guardrails required |
|---|---|---|---|
| MFA reset / re-enrol (#3) | **CRITICAL** | Account takeover. CISA describes attackers calling help desks to get passwords and MFA reset [18]. Google advises turning off self-service MFA resets during elevated threat periods [18]. | Not an Assist tool. Technician only, with out-of-band identity proof (call back a number already on file, or manager approval). |
| Admin rights / LAPS reveal (#5) | **CRITICAL** | Privilege escalation. The built-in admin has full control, and LAPS exists to stop pass-the-hash and lateral movement [15]. | Never through chat. Meet the need another way (catalog install) or use time-limited elevation through PAM with expiry and audit. |
| Install unknown software (#21) | **CRITICAL** | Malware running as SYSTEM, licence breach | Catalog-only installs. Anything off-catalog becomes a ticket. Never follow a link or file the person pastes. |
| Uninstall or stop AV, EDR or the Breeze agent (#23, #29) | **CRITICAL** | Device goes blind and unmanaged | Hard deny list by service and package name, enforced on the server, not in the prompt |
| Turn off AV, add exclusions, turn off firewall (#37, #13) | **CRITICAL** / HIGH | Defence evasion (T1562.001) [17]. Exclusions reduce protection and should be documented and reviewed [16]. | Never via Assist. Technician change with a written reason and an expiry. |
| Delete shadow copies / restore points, irreversible OS cleaners (#45, #27) | **CRITICAL** | Recovery is gone. This is a ransomware step (T1490) [17]. | Keep `system_cleanup` off the Assist whitelist. `disk_cleanup` only in its temp/cache/trash categories. |
| Password reset / unlock (#1, #2) | **HIGH** | Account takeover through impersonation [18] | SSPR with MFA, or a technician with identity check. Assist only links to it and raises a ticket. |
| Folder, share or mailbox access (#15, #16, #31) | **HIGH** | Data exposed to the wrong people; GDPR/HIPAA-type compliance breach | Technician plus data-owner approval. Never "Everyone" permissions. |
| Permanent delete / delete outside the profile (#19) | **HIGH** | Unrecoverable data loss | Default to the agent trash. `permanent: true` and system paths need a technician. Show the exact list first. |
| Restore from quarantine (#38) | **HIGH** | Malware comes back | Technician only, after review |
| BitLocker key (#39) | **HIGH** | Anyone holding the key can read the disk | Owner self-service in Entra [14] or a technician. Never shown in a chat transcript. |
| Undo update / System Restore (#44) | **HIGH** | Security fixes removed, apps rolled back | Technician |
| AI mouse and keyboard control (#50) | **HIGH** | Anything the person could do: send mail, approve payments, change settings. Text on screen can inject instructions. | Per-session technician approval. The person can see it and stop it. Refused under consent-required policy (already the case). Log every action. |
| Network isolation (#40), CIS remediation (#41), network scan (#51) | **HIGH** | Person cut off; apps or sign-in broken; IDS alarms | Technician-initiated work. Questionable on an end-user surface at all (see note below). |
| Suspected phishing (#32) | **HIGH** (incident) | Account or device already compromised | Ticket straight away. Assist must not declare "you're safe". |

**Cross-cutting guardrails** (OWASP LLM06 "Excessive Agency" [19]: limit functions, limit permissions, a human approves high-impact actions, the downstream system enforces authorisation, log everything):

1. **Enforce on the server, not in the prompt.** The current consent for `create_support_ticket` and "explain before destructive steps" exists only in the system prompt (`helperAiAgent.ts`). A prompt can be argued around, or overridden by text injected from a file or the screen.
2. **Watch PAM auto-approve rules.** On Assist, PAM is the only gate for tier 2+. A broad `auto_approve` rule silently gives the extended tools to the end user. Recommend a lint or warning on rules that auto-approve `computer_control`, `execute_command`, `file_operations` write/delete, `s1_isolate_device` or `apply_cis_remediation` for helper sessions.
3. **Question whether the extended set belongs on an end-user surface.** `s1_isolate_device`, `network_discovery` and `apply_cis_remediation` are technician tasks. Having them in Assist mainly adds attack surface.
4. **Screenshots are personal data.** Ask the person every time, keep the 24-hour retention, and never attach them to a ticket automatically.

---

## 3. Gaps: top 10 for Assist to add next, in priority order

1. **A work record ticket for everything Assist changed** (the owner's request). The parts already exist. Every Assist tool call writes an `ai_tool_executions` row (tool, redacted input, status, PAM decision), and `createAssistTicket` (`services/deviceHelp/helpTicket.ts`) already files device tickets. Add this: when a tier 2+ tool finishes on the Assist path (or when the session ends), file or append to one ticket per session. It should hold what the person asked for, each action in plain words, inputs (redacted), who approved it (PAM request id and technician), result, and timestamps. The ticket is closed if the problem was fixed and open if not. This gives a full trail without anyone having to ask for it.
2. **An in-chat "confirm" step that the server enforces.** Today an action either runs freely (tier 1) or waits for a technician (tier 2+). Low and Medium actions need a middle step: the person presses Confirm on a card that shows the exact action. Use it for spooler restart, cleanup execute, ending a process, service-allowlist restarts, and filing a ticket. That keeps technicians out of trivial approvals and moves ticket consent out of the prompt.
3. **A vetted "fix printing" action:** restart Spooler and clear the stuck queue as one step. Printers are the #2 request [5][6], and today this takes two PAM approvals.
4. **Install or update from the approved catalog** (#20, #22). Wrap the existing technician-side software tools as a device-pinned, catalog-only Assist tool. The largest ticket category is software [4], and other RMM vendors offer self-service from their tray or user portal [7][8][9][10].
5. **Vetted network repairs** (#10): flush DNS, renew IP, restart the Wi-Fi adapter, plus a Wi-Fi/VPN diagnostic report. Add them as fixed `execute_command` types, not a shell.
6. **Restart with warning and deferral** (#43): "restart now / in 1 hour / tonight", with a save-your-work warning. The fork's restart-notice work is a natural base.
7. **File recovery** (#17, #47): restore from the Recycle Bin or Previous Versions, and, where backup is configured, a device-pinned file-level restore that always restores to a new folder.
8. **Sign-in and MFA hand-off, not action** (#1–#3): recognise these requests, send the person to SSPR or the right portal, and raise a ticket flagged "identity check needed". Explicitly refuse to perform them. This is the biggest request category [1][2], so handling it well matters even though the answer is "no".
9. **Audio, display and device fixes** (#33–#35): set the default audio device, restart `Audiosrv`, rescan hardware. All Low risk; today they need `computer_control` (extended plus PAM).
10. **Office/Outlook repair** (#25, #30): Click-to-Run Quick Repair, and a new Outlook profile that renames (never deletes) the OST.

Housekeeping, also needed: fix the `helper.mdx` drift listed at the top, and add a server-side deny list (security services and packages, the agent, AV settings, shadow copies) that applies at every permission level.

---

## Sources

1. Ivanti, help desk survey of 300 IT professionals (2019 data): https://www.ivanti.com/blog/study-professionals-work-pto
2. ControlUp ticket study (1,069,110 tickets), reported by Campus Technology: https://campustechnology.com/articles/2026/11/09/sign-in-problems-are-primary-drivers-of-help-desk-tickets-study-finds.aspx and Redmond Magazine: https://redmondmag.com/articles/2026/11/04/sign-in-problems-account-for-issues.aspx
3. Gartner 20–50% figure as quoted by Okta: https://okta.com/blog/2019/08/how-much-are-password-resets-costing-your-company and GCN: https://gcn.com/single-password-reset-button-costs-roughly/23078/
4. Fixify 2026 IT Help Desk Benchmark, via MSP Today: https://www.msptoday.com/topics/msp-today/articles/463697-what-50000-help-desk-tickets-reveal-the-next.htm
5. SolarWinds, the 10 most common service desk requests: https://www.solarwinds.com/blog/the-10-most-common-service-desk-requests
6. InvGate, most common help desk tickets: https://blog.invgate.com/common-help-desk-tickets
7. ManageEngine Endpoint Central self-service portal: https://www.manageengine.com/products/desktop-central/help/software-deployment/self-service-portal.html
8. NinjaOne self-service portal: https://www.ninjaone.com/endpoint-management/self-service-portal/ and tray automations: https://ninjaone.com/blog/systray-automations
9. N-able system tray application: https://documentation.n-able.com/remote-management/userguide/Content/systray_overview.htm
10. Kaseya Live Connect user portal: https://help.vsa9.kaseya.com/help/Content/VSA/33845.htm
11. Service catalog examples: Atlassian https://www.atlassian.com/itsm/service-request-management/service-catalog and Freshservice https://www.freshworks.com/freshservice/it-service-catalog/
12. Microsoft, Print Spooler troubleshooting: https://learn.microsoft.com/en-us/troubleshoot/windows-server/printing/print-spooler-service-not-running and https://support.microsoft.com/en-us/windows/fix-printer-connection-and-printing-problems-in-windows-fb830bff-7702-6349-33cd-9443fe987f73
13. Microsoft, winget install: https://learn.microsoft.com/windows/package-manager/winget/install
14. Microsoft, BitLocker recovery process (self-service from Entra ID): https://learn.microsoft.com/en-us/windows/security/operating-system-security/data-protection/bitlocker/recovery-process
15. Microsoft, Windows LAPS overview: https://learn.microsoft.com/en-us/windows-server/identity/laps/laps-overview
16. Microsoft, common mistakes with Defender exclusions: https://learn.microsoft.com/en-us/defender-endpoint/defender-endpoint-exclusions-common-mistakes
17. MITRE ATT&CK T1562.001 Disable or Modify Tools: https://attack.mitre.org/techniques/T1562/001 and T1490 Inhibit System Recovery: https://attack.mitre.org/techniques/T1490/
18. CISA/FBI advisory AA23-320A (Scattered Spider help desk social engineering): https://www.cisa.gov/news-events/cybersecurity-advisories/aa23-320a and Google UNC3944 hardening guidance: https://cloud.google.com/blog/topics/threat-intelligence/unc3944-proactive-hardening-recommendations
19. OWASP Top 10 for LLM Applications 2025, LLM06 Excessive Agency: https://genai.owasp.org/llmrisk/llm06:2025-excessive-agency/

Breeze code referenced: `apps/api/src/services/helperToolFilter.ts`, `aiAgentSdkTools.ts` (tool tiers), `aiGuardrails.ts`
(tier 3 action lists), `aiToolSchemas.ts` (`executeCommandShape`), `aiAgentSdk.ts` (Assist PAM branch),
`pamToolActionGovernance.ts`, `aiToolsSupportTicket.ts`, `helperAiAgent.ts` (system prompt),
`apps/docs/src/content/docs/agents/helper.mdx`.
