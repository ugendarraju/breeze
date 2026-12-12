# Customizations

This fork tracks [LanternOps/breeze](https://github.com/LanternOps/breeze) as the `upstream` remote.
Sync with `.\scripts\dev\sync-upstream.ps1`.

Rule of thumb: put new features in new files; keep edits to upstream files to small hooks.
Every upstream file we modify gets a row below, so merge conflicts have a checklist.

## Added files (ours, never conflict)

| Path | Purpose |
|---|---|
| `CUSTOMIZATIONS.md` | This log |
| `scripts/fork/setup-ubuntu.sh` | One-shot Breeze setup on fresh Ubuntu 24.04 (local VirtualBox VM, later the VPS) |
| `scripts/fork/Caddyfile.local` | Local HTTPS (Caddy internal CA, nip.io hostnames) in front of the dev stack |
| `scripts/dev/sync-upstream.ps1` | Merge upstream changes into this fork |
| `apps/web/src/components/admin/PartnersAdmin.tsx` (+ `.test.tsx`) | Platform-operator partner directory: list every MSP, activate / suspend / reactivate, open workspace. Uses the existing system-scope `GET`/`PATCH /orgs/partners` API (gentle, reversible suspend; never `suspend-for-abuse`) |
| `apps/web/src/pages/admin/partners.astro` | Route `/admin/partners` for the page above |

| `apps/api/src/services/partnerSignupInvites.ts` (+ `.test.ts`) | One-time technician signup invites, stored in Redis (`partner-invite:*`). Single use via `GETDEL` of the token key; no table, so no fork migration |
| `apps/api/src/routes/admin/partnerSignupInvites.ts` | `GET/POST/DELETE /admin/partner-invites` (platform admin; MFA on mutations; audited by `platformAdminMiddleware`) |
| `apps/api/src/routes/auth/register.invite.test.ts` | Invite gate tests for `/auth/register-partner` |
| `apps/web/src/components/admin/PartnerInvitesPanel.tsx` (+ `.test.tsx`) | "Technician invites" panel on `/admin/partners`: create link (shown once), list, revoke |

## Modified upstream files (check these after every sync)

| Path | Change | Why |
|---|---|---|
| `apps/api/src/routes/admin/index.ts` | Mount `partnerSignupInviteAdminRoutes` at `/partner-invites` | Invite admin API |
| `apps/api/src/routes/auth/schemas.ts` | Optional `inviteToken` on `registerPartnerSchema` | Invite signup |
| `apps/api/src/routes/auth/register.ts` | `/register-partner`: refuse without invite when `PARTNER_SIGNUP_INVITE_ONLY`; claim the invite after input checks (a claimed link is never reopened) | Invite-only signup |
| `apps/api/src/services/pendingRegistration.ts` | Optional `signupInviteId` on the pending record | Carries the invite to step 2 |
| `apps/api/src/routes/auth/verifyEmail.ts` | Refuse invite-less records in invite-only mode; invited partners created `pending` with an approval `statusMessage` and skip the `registration` partner hook (it could otherwise activate them); link invite → partner; redirect to `/account/inactive` | Admin approval of invited technicians |
| `apps/api/src/routes/config.ts` | Top-level `signupInvites.inviteOnly` in `GET /config` (kept out of `registration` so upstream tests stay untouched) | Web gate |
| `apps/web/src/stores/featuresStore.ts` | `signupInviteOnly` slice; `useRegistrationGate` also returns `inviteOnly` | Web gate |
| `apps/web/src/stores/auth.ts` | `apiRegisterPartner` optional `inviteToken` arg | Invite signup |
| `apps/web/src/components/auth/PartnerRegisterPage.tsx` | Read `#invite=` from the URL; "invitation only" card when invite-only and no invite | Invite signup |
| `apps/web/src/components/auth/LoginForm.tsx` | Hide "Register your MSP" when invite-only | Invite-only signup |
| `apps/web/src/pages/admin/partners.astro` | Render `PartnerInvitesPanel` under `PartnersAdmin` | Invite UI |
| `.env.example` | `PARTNER_SIGNUP_INVITE_ONLY` | Documents the switch |
| `apps/web/src/components/layout/Sidebar.tsx` | One `Partners` item at the top of the `administration` section | Sidebar link to `/admin/partners` |
| `apps/web/src/locales/*/common.json` (8 files) | `nav.partnersAdmin` key next to `nav.deletionRequests` | `Sidebar.nav.test.tsx` requires every nav item to have a translated key |
| `apps/web/src/styles/globals.css` | Rules after the global `select { padding-right }`: zero block padding on `h-6`..`h-10` selects; opaque tint + `z-index` on `thead.sticky.bg-muted/40` and `/30` | Fixed-height selects clipped their text (forms plugin padding); translucent sticky table headers let rows show through (Software tab and ~17 other tables) |
| `apps/web/src/components/devices/DeviceDetails.tsx` | Header icon uses `getDeviceRoleIcon(device.deviceRole)` (Monitor when unknown) | Servers, printers etc. no longer all show a monitor |

## Operational notes (not in git)

- The partner directory needs a **system-scope platform admin**: `is_platform_admin = true` and **no** `partner_users` / `organization_users` rows. Breeze has no UI to create one; it is inserted with SQL. A partner-member platform admin (e.g. `admin@breeze.local`) gets a 403 there by design.

## Battery health (fork)

Per-OS system scripts read laptop battery health and save it as device custom fields; the Power section shows it, and a low reading raises an alert. Uses the official signed agent (no agent change).

| Path | Kind | What |
|---|---|---|
| `apps/api/src/services/batteryHealthScript.ts` (+ `.test.ts`) | added | "Battery Health (Windows / macOS / Linux)" system library scripts; write-back field keys |
| `apps/api/src/services/batteryHealthProvisioning.ts` | added | Per partner, once (Redis set `fork:battery-health:provisioned-partners`): 3 number custom fields (`scriptWrite`) + one monthly partner-wide automation per OS, filtered to that OS. Runs at API boot and hourly |
| `apps/api/src/services/batteryHealthAlerts.ts` (+ `.test.ts`) | added | Health < 50% → rule-less alert via `createSourcedAlert` (`configItemName: battery_health`); auto-resolves at ≥ 50%; dismissal respected |
| `apps/web/src/components/devices/batteryHealth.ts` (+ `.test.ts`) | added | Health % / capacities from custom fields |
| `apps/api/src/services/systemScriptLibrary.ts` | modified | `...FORK_SYSTEM_LIBRARY_SCRIPTS` at the end of `SYSTEM_LIBRARY_SCRIPTS` |
| `apps/api/src/index.ts` | modified | `startBatteryHealthProvisioning()` after `ensureSystemLibraryScripts` |
| `apps/api/src/services/customFields/scriptWriteBack.ts` | modified | `evaluateBatteryHealthAlertSafely(device, writes)` after values are persisted |
| `apps/web/src/components/devices/DeviceInfoTab.tsx` | modified | Battery Health / Design Capacity / Full Charge Capacity / Charge Cycles rows in the Power section |
| `apps/web/src/locales/*/devices.json` (8 files) | modified | `deviceInfoTab.batteryHealth`, `designCapacity`, `fullChargeCapacity`, `chargeCycles` |

Parked alternative: branch `feature/battery-health-agent` collects the same data in the agent itself (needs our own signed agent builds).
### Registries updated for the invite feature (upstream guard tests)

| Path | Change |
|---|---|
| `apps/api/src/services/mcpCoverage.ts` | `'admin/partnerSignupInvites.ts': { exempt: 'platform_admin' }` |
| `apps/api/src/system/connections/internalEnvVars.ts` | `PARTNER_SIGNUP_INVITE_ONLY` |
| `apps/api/src/__tests__/orgSettingsWriters.contract.test.ts` | `verifyEmail.ts` write sites 3 → 4 |
## Library scripts listed on the Scripts page (fork)

| Path | Change |
|---|---|
| `apps/web/src/components/scripts/ScriptsPage.tsx` | Loads the list with `includeSystem: true`; Edit / Duplicate on a built-in script opens Import from Library |
| `apps/web/src/components/scripts/ScriptList.tsx` | No Edit / Delete buttons on `isSystem` rows (Run and the copy button stay) |
## Software tab: updates filter + bulk update (fork)

| Path | Change |
|---|---|
| `apps/web/src/components/devices/DeviceSoftwareInventory.tsx` | "Updates only" toggle, row checkboxes on updatable rows, "Select all with updates", "Update selected (N)" (sequential, one summary toast); `queueSoftwareAction` gains `quiet` and returns success |
| `apps/web/src/components/devices/DeviceSoftwareInventory.bulk.test.tsx` | added: tests for the above |
| `apps/web/src/locales/*/devices.json` (8 files) | `deviceSoftwareInventory.bulk.*` |

## Manual warranty dates (fork)

| Path | Change |
|---|---|
| `apps/api/src/routes/devices/warranty.ts` | `PUT /devices/:id/warranty/manual` (dates saved via `applyWarrantyImport`, data_source `import`; 409 for agent-owned; audited) |
| `apps/api/src/routes/devices/warranty.test.ts` | MFA gate count pin 1 -> 2 |
| `apps/api/src/routes/devices/warranty.manual.test.ts` | added: route tests |
| `apps/web/src/components/devices/WarrantyManualControls.tsx` (+ `.test.tsx`) | added: "Edit dates" + "Check on vendor site" (ASUS global, Acer, Microsoft, Dell service tag, HP, Lenovo) |
| `apps/web/src/components/devices/DeviceWarrantyCard.tsx` | Renders `WarrantyManualControls` beside Refresh |
| `apps/web/src/locales/*/devices.json` (8 files) | `deviceWarrantyCard.manual.*` |

## Software tab: exact winget package for updates (fork)

Windows `software_update` commands are only sent with an exact winget id (never a name-based guess, which matched the msstore listing for OBS Studio and failed under SYSTEM). The id also replaces the payload `name`, so the agent's `--name` retry can't drift to another source.

| Path | Change |
|---|---|
| `apps/api/src/routes/devices/softwareUpdateMatch.ts` (+ `.test.ts`) | `toWingetPackageId` strips the stored `winget:` prefix; `updatePackageId` is now the bare id |
| `apps/api/src/services/softwareUpdateTarget.ts` (+ `.test.ts`) | added: resolves the id (request, agent-reported patch, unique `winget_package_index` name+publisher hit) |
| `apps/api/src/routes/devices/softwareActions.ts` (+ `.test.ts`) | Windows update resolves the id or returns 422 `PACKAGE_UNRESOLVED`; payload `name`/`packageId` = id, `displayName` = row name |
| `apps/api/src/services/aiToolsDeviceSoftware.ts` (+ `aiToolsSoftwareDevice.handlers.test.ts`) | Same rule for `manage_device_software` |
| `apps/web/src/components/devices/DeviceSoftwareInventory.tsx` (+ `.bulk.test.tsx`) | Sends the bare id; Windows Update disabled with a reason when the id is unknown; bulk summary counts skipped rows |
| `apps/web/src/locales/*/devices.json` (8 files) | `deviceSoftwareInventory.reasons.noExactPackage`, `deviceSoftwareInventory.bulk.skipped` |
## Get help link: account-less tickets from a managed computer (fork)

The person at a managed computer opens a per-device link (`/help#<token>`, usually from a "Get help" desktop shortcut) and sends a ticket with name, phone, company, email, problem and an optional screenshot. No account. The ticket lands on the device's org, linked to the device (queue and the device Tickets tab). No agent or helper change.

- **Token**: derived, never stored: `base64url(deviceId | version | HMAC(secret-derived key, deviceId:version))`. Technicians can re-display it any time. Rotate/disable state is a Redis hash `fork:device-help:<deviceId>` (`v`, `off`); no hash means v1, enabled. No table, no migration.
- **Public API** (`/api/v1/device-help/public/{check,submit}`): token in the body, never the URL; returns no tenant data; per-IP and per-device rate limits; one PNG/JPEG/WebP (sniffed) up to 10 MB.
- **Ticket**: `createTicket` with system actor "Get help form" (source `api`, requester name/email; phone/company in the description); the screenshot goes on one public comment as a normal ticket attachment.

| Path | Kind | What |
|---|---|---|
| `apps/api/src/services/deviceHelp/helpLinkToken.ts` (+ `.test.ts`) | added | Mint/verify the link, rotate/disable state |
| `apps/api/src/services/deviceHelp/helpTicket.ts` (+ `.test.ts`) | added | Form -> ticket + screenshot attachment |
| `apps/api/src/services/deviceHelp/helpShortcutScripts.ts` (+ `.test.ts`) | added | "Get Help Desktop Shortcut (Windows / macOS / Linux)" system scripts (`help_url`, `action`) |
| `apps/api/src/services/deviceHelp/helperPortalOverlay.ts` (+ `.test.ts`) | added | Breeze Assist tray "Open Breeze Portal" opens the device Get help form (per-device `portalUrl`); every device also gets HelpPoint tray branding by default ("Open HelpPoint Assist", "Open Support Ticket"), partner/org branding policies still win; the "This computer" tray item is hidden on every device |
| `apps/api/src/services/helperSettings.ts` | modified | Helper settings leave through `withDeviceHelpPortal` (3 return sites); Breeze Assist defaults ON with no Request Support when no policy/org setting decides (`getOrgHelperSettings` unset -> true) |
| `apps/api/src/services/deviceHelp/helpTicketAssignee.ts` (+ `.test.ts`) | added | Get help ticket -> routing rule, else partner default assignee, else oldest active partner staff |
| `apps/api/src/services/deviceHelp/assistSettingsAccess.ts` (+ `.test.ts`) | added | "Breeze Assist Settings Access (Windows)" system script + per-partner automation (every 2 h, Windows): gives each signed-in user read access to its own `C:\ProgramData\Breeze\sessions\<id>` (the agent leaves it SYSTEM/Admins-only, so the tray used defaults) |
| `apps/api/src/services/batteryHealthScript.ts` | modified (fork file) | `FORK_SYSTEM_LIBRARY_SCRIPTS` also includes `ASSIST_SETTINGS_ACCESS_SCRIPT` |
| `apps/api/src/index.ts` | modified | `startAssistSettingsAccessProvisioning()` after the battery provisioning call |
| `.github/workflows/fork-build-helper.yml` | added | Manual build of the unsigned Windows Breeze Assist MSI at a chosen version (artifact only) |
| `apps/api/src/__tests__/integration/agentPolicyResolversPartnerWide.integration.test.ts` | modified | No-policy helper path now expects `enabled: true` (fork default) |
| `apps/api/src/routes/deviceHelpPublic.ts` (+ `.test.ts`) | added | Public check/submit |
| `apps/api/src/routes/deviceHelp.ts` (+ `.test.ts`) | added | Technician GET / rotate / disable (`devices.read` / `devices.write`, org + site access, audited) |
| `apps/web/src/pages/help.astro` | added | Public page |
| `apps/web/src/components/deviceHelp/DeviceHelpForm.tsx` (+ `.test.tsx`) | added | Public form |
| `apps/web/src/components/deviceHelp/DeviceHelpLinkPanel.tsx` (+ `.test.tsx`) | added | Device Tickets tab panel: copy, install shortcut, new link, turn off |
| `apps/api/src/index.ts` | modified | Mount `/device-help/public` (before) and `/device-help` |
| `apps/api/src/middleware/bodyLimit.ts` | modified | `/api/v1/device-help/public/submit` shares the ticket-attachment 10 MB carve-out |
| `apps/api/src/services/ticketChildWriters.ts` | modified | Register `deviceHelp/helpTicket.ts::attachHelpScreenshot` (ticket lock first) |
| `apps/api/src/services/mcpCoverage.ts` | modified | Exemptions for `deviceHelp.ts`, `deviceHelpPublic.ts` |
| `apps/api/src/__tests__/routerAuthGate.contract.test.ts` | modified | `deviceHelpPublicRoutes` in `EXEMPT` |
| `apps/api/src/services/batteryHealthScript.ts` (+ `.test.ts`) | modified (fork file) | `FORK_SYSTEM_LIBRARY_SCRIPTS` also spreads `HELP_SHORTCUT_SCRIPTS` (count 3 -> 6) |
| `apps/api/src/services/systemScriptLibrary.test.ts` | modified | Parameter env-var check accepts bash `$NAME` / `${NAME` for bash scripts |
| `apps/web/src/components/devices/DeviceDetails.tsx` | modified | Tickets tab renders `DeviceHelpLinkPanel` above `DeviceTicketsTab` |
| `apps/web/src/locales/*/devices.json`, `*/pages.json` (8 + 8 files) | modified | `deviceHelp.panel.*`, `deviceHelp.form.*`, `titles.deviceHelp` |
## Device Drivers tab (fork)

Windows only. Scan lists installed drivers and newer ones from Windows Update (matched by hardware ID) and from the maker's tool when installed (Dell Command Update, HP Image Assistant, Lenovo Thin Installer / System Update). Technician-confirmed installs; never restarts the device. All device work runs as system library scripts (no agent change).

| Path | Change |
|---|---|
| `apps/api/src/services/driverScripts.ts` (+ `.test.ts`) | added: Driver Scan / Driver Install / Driver Tool Install (winget) scripts and output parsers |
| `apps/api/src/services/batteryHealthScript.ts` | `FORK_SYSTEM_LIBRARY_SCRIPTS` also spreads `DRIVER_SCRIPTS` |
| `apps/api/src/services/batteryHealthScript.test.ts` | fork-script count check counts battery scripts only |
| `apps/api/src/routes/devices/drivers.ts` | added: `GET /devices/:id/drivers`, `POST .../drivers/scan`, `.../drivers/install`, `.../drivers/install-tool` |
| `apps/api/src/routes/devices/index.ts` | mounts `driversRoutes` |
| `apps/api/src/middleware/selfManagedDbContextRoutes.ts` | registers the three drivers POST routes |
| `apps/api/src/services/mcpCoverage.ts` | `devices/drivers.ts` exempt (`human_only_oem_updates`) |
| `apps/web/src/components/devices/DeviceDriversTab.tsx` (+ `.test.tsx`) | added: Drivers tab |
| `apps/web/src/components/devices/DeviceDetails.tsx` | `drivers` tab (Windows, Inventory group under More) |
| `apps/web/src/locales/*/devices.json` (8 files) | `deviceDrivers.*`, `deviceDetails.drivers`, `deviceDetails.driversTitle` |

## Software tab: guarded Windows updates, user notice, "Close & update" (fork)

Every Windows update from the Software tab (single Update, bulk "Update selected", and "Close & update") is one `POST /devices/:id/software/update-batch` request. The API resolves each package's exact winget id and install folder, runs a short read-only SYSTEM script that lists the programs holding each package's files, sends ONE `notify_user` notice to the signed-in user (needs the Breeze user helper) naming the updates and the programs to close, then dispatches ONE SYSTEM script for the batch: unblocked packages update first, blocked ones wait up to 10 minutes for the user to close the programs ('wait') or have them force-stopped ('force', technician-confirmed "Close & update"), each via `winget upgrade --exact --id <id> --source winget`. Per-package outcomes and blockers are printed as `BREEZE_SOFTWARE_UPDATE {json}` lines and shown live on each Software-tab row (queued, updating, updated, blocked, or failed with a one-line reason, polled every 5 s; when an update run finishes the API queues one `refresh_inventory` for the device, skipped while one is already pending) via `GET /devices/:id/software/update-status`. Offline devices, or callers without scripts.execute, fall back to the plain queued `software_update` per package. Scripts respect maintenance windows. Core Windows processes, explorer, and the script's own parents (the agent) are never stopped.

| Path | Change |
|---|---|
| `apps/api/src/services/softwareGuardedUpdate.ts` (+ `.test.ts`) | added: folder derivation/safety checks, detect + update script builders, marker parser, user notice text |
| `apps/api/src/routes/devices/softwareUpdateBatch.ts` (+ `.test.ts`) | added: `POST /devices/:id/software/update-batch`, `GET /devices/:id/software/update-status` |
| `apps/api/src/services/softwareUpdateInventoryRefresh.ts` (+ `.test.ts`) | added: queues one `refresh_inventory` after a finished update run (deduped) |
| `apps/api/src/services/commandResultHandlers.ts` | `script` handler also refreshes inventory after a guarded update script; new `software_update` handler does the same on success |
| `apps/api/src/routes/agents/commands.ts` | `software_update` added to `REGISTRY_DISPATCHED_COMMAND_TYPES` (REST result path) |
| `apps/api/src/routes/devices/index.ts` | mounts `softwareUpdateBatchRoutes` |
| `apps/api/src/services/mcpCoverage.ts` | `devices/softwareUpdateBatch.ts` exempt (internal_plumbing) |
| `apps/web/src/components/devices/DeviceSoftwareInventory.tsx` (+ `.test.tsx`, `.bulk.test.tsx`) | Windows updates use the batch endpoint; "Close & update" button + confirm dialog; live per-row update status |
| `apps/web/src/locales/*/devices.json` (8 files) | `deviceSoftwareInventory.closeUpdate.*`, `deviceSoftwareInventory.guarded.*` |
| `apps/api/migrations/2027-02-16-220000-platform-ai-key.sql`, `apps/api/src/db/schema/platformAiKey.ts`, `apps/api/src/services/platformAiKey.ts` (+ `.test.ts`), `apps/api/src/routes/admin/platformAiKey.ts`, `apps/web/src/components/admin/PlatformAiKeyCard.tsx` | added | Platform AI key set by a platform admin in Admin → AI Models (encrypted, system-only table, applied to `process.env.ANTHROPIC_API_KEY` in every process; the server's env still wins). Registered in `encryptedColumnRegistry.ts`, the coverage manifest and `rls-coverage` (EXEMPT + INTENTIONAL_UNSCOPED). Boot hook in `index.ts`, route mounted in `routes/admin/index.ts`, card in `AiModels.tsx`, English text in `locales/en/admin.json` |
| `apps/api/src/services/aiToolsSupportTicket.ts` (+ `.test.ts`); one `// fork` line each in `aiToolExposure.ts` (AGENT_HUMAN_ONLY_TOOLS), `aiTools.ts`, `aiAgentSdkTools.ts` (TOOL_TIERS + tool declaration), `aiToolSchemas.ts`, `aiGuardrails.ts` (TOOL_PERMISSIONS), `helperToolFilter.ts` (BASIC_TOOLS + HELPER_TOOL_SCOPING, test list), `aiModels/toolProfiles.ts` (HELPER_MINIMAL_TOOLS, helper PROFILE_PREFIX_TOKENS), `aiToolCompactDescriptions.ts`, `wisp/toolSubjects.ts` (WISP_NON_FOCAL_TOOLS), `helperAiAgent.ts` (capability line + rule 5); `deviceHelp/helpTicket.ts` (`createAssistTicket`, shared `helpTicketDeviceOverLimit`), `routes/deviceHelpPublic.ts` (+ test mock) | added | `create_support_ticket`: the HelpPoint Assist chat raises a ticket for its own computer through the Get-help form path (same device checks, technician assignment and 10/hour per-device budget). Tier 1, helper principals only, phone or email required, prompt makes the assistant read the ticket back and wait for a yes. Replaces upstream propose_request until upstream ships per-person Assist identity (`minPrincipalCapableAssistVersion` is empty). |
| `apps/web/src/components/configurationPolicies/featureTabs/HelperTab.tsx` (+ test), `apps/web/src/locales/*/policies.json` (8 files), `packages/shared/src/validators/helperPolicySettings.ts` | changed | "AI permission level" (Basic / Standard / Extended) on the Breeze Assist policy tab. The API already read `permissionLevel` from the helper policy (`services/helperPermissions.ts`) but no screen set it. Absent = Standard. |

## Installers and updates on the hidden service desktop (fork)

The agent installs, updates and uninstalls as SYSTEM in session 0, where no one can answer a dialog. Proven on a real laptop: an interactive NSIS uninstaller (winget's uninstallPrevious with no QuietUninstallString) waited forever, and `IsWindowVisible` is false for every window on that window station, so the upstream hang check never saw it.

| Path | Change |
|---|---|
| `agent/internal/hangwatch/` | added: hang detector (flat CPU+I/O for 90 s while a window waiting for input is shown) and job/window probes. Visibility comes from each window's own `WS_VISIBLE` style (and its parents up to the dialog), not `IsWindowVisible`; only `#32770` dialogs or windows with buttons count |
| `agent/internal/winproc/resume_windows.go` | added: suspended-start resume shared by executor and tools |
| `agent/internal/executor/` (`executor.go`, `job.go`, `job_windows.go`, `hangwatch*.go`) | opt-in `hangWatch` for server scripts; after a hang-watched script exits, the job gets up to 2 min to drain, then stuck leftovers are stopped and named in stderr. Ordinary scripts keep upstream's release-on-exit |
| `agent/internal/remote/tools/software_*.go` | uninstall: registry silent command first (MSI code, QuietUninstallString, or one derived from the detected NSIS/Inno engine, never guessed); install/update/uninstall attempts run in a job with the hang watch; no retry after a hang or timeout |
| `agent/internal/heartbeat/handlers.go`, `handlers_script.go` | pass `hangWatch` through; re-report inventory after a failed update |
| `apps/api/src/services/softwareGuardedUpdate.ts` (+ test), `scriptDispatch.ts`, `commandTimeouts.ts`, `routes/devices/softwareUpdateBatch.ts` | guarded update script opts into `hangWatch`, sets a temporary engine-derived QuietUninstallString during `winget upgrade` (restored after), prints winget's diagnostic log tail on failure; `SOFTWARE_UPDATE` in the long timeout tier |

## Publishing fork agent builds through Breeze auto-update (fork)

Fork agent builds reach every enrolled machine through Breeze's own auto-update, using upstream's `BINARY_SOURCE=local`
mode: no code change on agent or server. The server signs each staged binary's update manifest with its per-deployment
Ed25519 key; agents pin that key from the heartbeat (first key only) and verify every update against it. Windows
self-update never checks Authenticode, so unsigned exes update fine (MSI installs and SmartScreen are a separate matter).

| Path | Change |
|---|---|
| `scripts/fork/publish-agent.sh` | added: `scripts/fork/publish-agent.sh <X.Y.Z>` re-stamps the gitignored `.syso` with go-winres, builds agent / user-helper / watchdog / backup (windows/amd64, self-host edition) through `agent/scripts/build-edition.sh`, uploads to the server and runs the installer below. `--build-only` builds to `dist/fork-agent/<v>/` only; `--with-linux` adds linux amd64/arm64 (untested). macOS is not built (unsigned binaries are refused by the macOS updater). Needs `BREEZE_PUBLISH_SSH=user@host` (value in `internal/`) |
| `scripts/fork/install-agent-build.sh` | added: server side. Checks SHA-256, refuses a non-newer version, keeps the previous build, swaps files into `AGENT_BINARY_DIR`, sets the VERSION file and `BREEZE_VERSION` to the new version, restarts `breeze-api` and checks all four components are registered, promoted and signed `deploy-*` |
| `docs/ai/` | added: project docs (template), with the publish flow, rollback, env keys and decisions |

**One-time server setup** (done on the dev VM 2026-12-12; `.env` backup `~/breeze/.env.bak-before-local-mode`):
`BINARY_SOURCE=local`, absolute `AGENT_BINARY_DIR`, `VIEWER_BINARY_DIR`, `BINARY_VERSION_FILE`, `AGENT_AUTO_PROMOTE=true`.
Stage upstream's `breeze-agent.msi` (new-machine installs, then auto-update to the fork build) and
`breeze-viewer-windows.msi`, after checking them against the official signed `release-artifact-manifest.json`. Do NOT
copy that manifest pair into the binaries folder, and do NOT stage upstream helper installers (re-offer loop).
Back up the `manifest_signing_keys` row and `APP_ENCRYPTION_KEY` (losing either means re-enrolling every machine).

**Versions:** upstream minor + patch 101 and up (0.132.101, 0.132.102, ...); after an upstream merge, 0.133.101.
Agents refuse downgrades: a bad build is fixed by publishing a higher one. Rollout gates: org/partner update policy
(manual / maintenance window) and per-org version pins.
