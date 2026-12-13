# Software update: ask the user before closing apps (design draft)

_Status: DRAFT, 2026-12-13. Owner review pending; no code yet. Produced by a three-design panel (agent-owned, API-owned, smallest-change) plus a judge, then an independent advisor review (Codex is not installed on this PC, so the second opinion was the advisor model, not Codex)._

Summary:
1. Winner: **C's split, upgraded**. The agent owns the prompt, the idle check and the timer in a small ledger. The API sends the guarded update script only when it's time to run, so the requester is re-checked at delivery and no SYSTEM script waits on disk.
2. Grafts: A's 3-button native `update.apps@1` dialog is the main renderer, and C's existing MB_YESNO path is the fallback. A and B contribute the separate deadline setting and the policy columns. A's live status columns on `devices` come in a later wave.
3. Two fixes to the drafts. "No user helper" is not "nobody signed in". And unattended force-close needs a graceful close first.

# Final design: ask before closing apps (Software tab guarded update)

## What the user sees
New prompt kind `update.apps@1` (class `PromptCopyBreeze`; app names are catalog arguments, never operator text), drawn by the native user helper's TaskDialogIndirect.
- **Title:** "Apps need to close to finish updates"
- **Body:** "Your IT team is updating {updates}. These apps must close first: {programs}. Save your work."
- **Consequence:** "If you choose Later, the update runs when this computer has been idle for {idle} minutes, and no later than {deadline}. Open apps will be closed then." When no postponements are left, it adds "This is the last postponement."
- **Buttons:**
  - **Later (update when I'm away)** is the single safe default. `buildNativePromptModel` rejects any decision without exactly one safe default (`errNoSafeDefault`, `userhelper/prompt_native.go:179`).
  - **Close apps and update now** is the proceed action.
- **Close / Esc** = Later and spends a postponement. **Timeout (10 min)** = postponed without spending one. The native renderer never turns a timeout into a decision (`prompt_native.go:10`). The agent applies this rule, and a user who is away is handled by idle anyway.
- **Fallback** when the kind is not enabled or not advertised: the legacy path restart prompts already use. `sessionbroker.Broker.RequestNotificationDecision` → `showNotifyPromptOS`, a MB_YESNO box with No as the default (`userhelper/notify_prompt_windows.go`). `notifyPromptLegend` explains the buttons: "Yes = close apps and update now, No = later". This is the same on-card versus legacy split as `heartbeat/restart_prompts.go:183-230`.
- **Correction to the brief.** `parseEnabledPromptKinds` (`services/promptHostConfig.ts:19`) takes a per-kind list. `PROMPT_HOST_ENABLED_KINDS=update.apps@1` turns on only this kind, and restart prompts stay legacy.

## States (agent ledger)
- **`asking`**
  - Close now → `go(close_now)`.
  - Later / timeout → `idle_wait`.
- **`idle_wait`**
  - Re-asks every `postpone_minutes` while budget remains.
  - All sessions idle → `go(idle)`.
  - Nobody signed in → `go(nobody_signed_in)`.
  - Deadline → `deadline_warned`.
- **`deadline_warned`**: `notice.info` / toast "In 5 minutes {programs} will close to finish updates" → `go(deadline)`.
- **`go(*)`**: the agent posts a single result, and the API dispatches the update script → `done` / `failed` (existing `parseMarkers` handling).
- **`cancelled`**: the technician cancels, or presses Close & update (which cancels the gate first).
- **Shortcuts at dispatch**: no blockers → today's Update. Device offline → today's `queuePlain`.

## Where state lives, and who drives the timer
- **Agent:** new package `agent/internal/softwaregate/`.
  - Ledger `software_update_gate.json` in the data dir: commandId, deadline, postponesUsed, postponedUntil, enrollment id. It follows the `patching.DeferralLedger` pattern: best effort, and the deadline is enforced separately (`patching/reboot_deferral.go:109`).
  - Postpone arithmetic reuses `ComputeDeferral` (`reboot_deferral.go:65`): base = scheduled time, clamped to the deadline.
  - Handler `software_update_gate` runs on its own goroutine. Re-arms from the ledger at startup, and a past deadline goes straight to `deadline_warned`.
  - An enrollment change discards the ledger. A reboot does not, because the update is still wanted.
- **API:** no new table.
  - The `device_commands` row of the gate command (status `sent`, deadline in its payload) is the record.
  - `getCommandTimeoutMs` (`services/commandTimeouts.ts:322`) returns deadline + 30 min for this type, so `jobs/staleCommandReaper.ts` does not reap it early.
- **Update dispatch:** on a `go` result, `commandResultHandlers.ts` schedules the dispatch with `runAfterDbContextCommit`. That is the pattern `scheduleRestartNoticeAfterUpdate` uses (`services/softwareUpdateInventoryRefresh.ts:110`).
  - It wraps `runOutsideDbContext(withSystemDbAccessContext(dispatchScriptToDevice(...)))` as the route does (`routes/devices/softwareUpdateBatch.ts:146-165`), with `triggeredBy` = the original technician.
  - At delivery, `commandClaimEligibility.ts` re-checks the requester's status and permissions. A revoked `scripts.execute` cancels the run.
  - The update script looks for blockers again when it runs. Wait mode if none remain (`close_now` always uses force).
  - The existing restart notice fires on the update result with no change.

## Idle detection (agent, local)
- Every 60 s, `sessionbroker.ListSessionsComplete` (`sessionbroker/detector.go:96`).
- **Idle** = every interactive session has `IdleKnown` and `IdleFor >= idle_minutes`.
- `IdleKnown=false`, an error or an incomplete list = not idle.
- Zero interactive sessions = nobody signed in.
- The local poll avoids B's sessions upload, which is up to 5 minutes old (`heartbeat/heartbeat.go:2765`).
- Test item, not a blocker: how idle reads for a disconnected RDP session. Unknown counts as not idle and the deadline still applies, so this is safe.

**Fix to C:** `RequestNotificationDecision` returns an empty result when there are no notify targets (`broker.go:1671`). That also happens when a user is signed in but their helper isn't running. "Nobody signed in" comes only from the detector. A signed-in user with no helper goes to `idle_wait` plus the deadline, never an immediate force-close. `shown=false` caused by `notifyPromptMu.TryLock` (a restart prompt is already open) means retry on the next tick.

## Technician view (Software tab)
- New button **"Ask user & update"** (`mode: 'ask'` in `softwareUpdateBatch.ts`).
- `deriveUpdateStatuses` (`services/softwareGuardedUpdate.ts:706`) adds `awaiting_user` to `UpdateState`, read from the gate row: "Waiting for user. Updates by {deadline}". After the result it shows "Updating (user closed apps / idle / deadline / nobody signed in)".
- **Cancel** sends `software_update_gate_cancel` through `runAction`.
- `STATUS_WINDOW_MS` (24 h) must cover the maximum deadline.

## Settings (settings.md rule 9)
- **Home:** Configuration Policy → Patch feature, new "App updates (Software tab)" section in `PatchTab.tsx`.
- **Columns** on `config_policy_patch_settings`:

| Column | Type | Default | Notes |
|---|---|---|---|
| `app_update_idle_minutes` | int | 15 | range 5–240 |
| `app_update_deadline_hours` | int | 8 | range 1–72 |
| `app_update_max_postpones` | int | 3 | 0 = no Later button |
| `app_update_postpone_minutes` | int | 60 | |

- **Level:** policy-owned. `configuration_policies` is org_id XOR partner_id (`schema/configurationPolicies.ts:91`), so it is partner-wide by default.
- **Resolver:** `resolvePatchConfigForDevice` plus a pure `appUpdateGateSettingsFrom()` that mirrors `rebootDeferralSettingsFrom`. Values go on the gate payload.
- **Count of places configured:** 0 before, 1 after. The `reboot_*` deferral columns (lines 327–329) are not reused, because that would join two concepts in one home.
- **Sweeps:** `patchInlineSettingsSchema`, the `partnerApi/configuration.ts` allowlist, the config mappers, and locales.

## Data and migrations
- **One file:** `2027-02-16-230000-patch-settings-app-update-gate.sql`. It sorts after `2027-02-16-220000-platform-ai-key.sql`, uses `ADD COLUMN IF NOT EXISTS`, writes no rows, and needs no scope `set_config`.
- **Tenancy:** the table has no `org_id`; it is keyed by `feature_link_id`. It is already in `migrationPartnerExportLocks.test.ts:205`, so no new tenancy shape and no cascade registration.
- **Command types:** add `software_update_gate` and `_cancel` to `CommandTypes` and to `COMMAND_OFFLINE_POLICY_REGISTRY` / `EXPLICITLY_CLASSIFIED_COMMAND_TYPES`. Both are fail-closed in `commandOfflinePolicy.test.ts:22,91`.
- Then run `pnpm db:check-drift`.

## File list
**Agent** (ships via `publish-agent.sh`)
- `softwaregate/` (loop, ledger, tests)
- handlers in `heartbeat/handlers.go`
- `promptkinds/update.go` + `registry.go` `Specs()`
- `ipc/prompt_kinds.go`
- `userhelper/prompt_native.go` `nativePromptKindsFor` (Windows user role)
- `promptcatalog/catalog/update.json`

**Shared**
- `promptHost/kinds.ts`
- byte-identical `promptCatalog/catalog/update.json`

**API**
- `softwareUpdateBatch.ts`
- `softwareGuardedUpdate.ts`
- `commandQueue.ts`
- `commandTimeouts.ts`
- `commandOfflinePolicy.ts`
- `commandResultHandlers.ts`
- `configPolicyPatching.ts`
- schema and migration

**Web**
- Software tab component
- `PatchTab.tsx`
- `locales/*/policies.json`

## Failure modes
- **Offline mid-wait:** the timer runs locally. The result posts on reconnect, then the API dispatches. A laptop that stays offline past the deadline updates on reconnect.
- **Result lost:** the reaper fails the row at deadline + 30 min, and the technician re-runs.
- **No user helper while signed in:** idle-wait plus the deadline, no prompt.
- **User signs out:** nobody signed in → update now.
- **Reboot or agent self-update:** re-armed from the ledger. An older agent answers that it doesn't know the command, and the API falls back to today's Update.
- **Permission revoked / requester removed:** cancelled at delivery by claim eligibility.
- **A second batch:** Close & update cancels the gate first; a new Ask replaces it.

## Waves
1. Agent gate using the legacy MB_YESNO renderer + API `mode: 'ask'` with hard-coded defaults + the command-type registries. Verify with OBS on the dev VM.
2. Settings: migration, resolver, Patch tab section.
3. `update.apps@1` kind, both catalogs, native helper. Set `PROMPT_HOST_ENABLED_KINDS=update.apps@1` on the dev VM.
4. Software tab statuses and Cancel; graceful close in the script.
5. Later: live gate status on `devices` scalar columns (the `rebootStatus` pattern, `schema/devices.ts:183-202`, plus export classification); `install_patches` and `queuePlain` follow-ups.

## Decisions the owner must make
1. **Unattended close behaviour.** Force mode runs `Stop-Process -Force` (`softwareGuardedUpdate.ts:394`), which loses unsaved work when an idle or deadline run closes apps for a user who never answered. **Recommend** CloseMainWindow, a 60 s grace, then force, for idle and deadline runs only.
2. **Deadline model.** **Recommend** a separate `deadline_hours` (default 8) over C's max × minutes formula. You asked for "a time frame", and a separate value is easier to explain.
3. **Default for the Software tab button.** **Recommend** adding "Ask user & update" as a third button first. Make it the default Update behaviour once proven on the VM.
4. **Keep Breeze Assist out of it.** **Recommend** native-only for `update.apps@1`. Assist cannot be rebuilt (no Rust toolchain), and native advertising alone routes the kind correctly.

## Rejected alternatives
- **A (agent stores and runs the script later):** skips the delivery-time permission check, leaves a SYSTEM script on disk for up to a day, and needs hash and integrity machinery.
- **B (API table + BullMQ):** a new `org_id` table with full cascade, merge and export registration, idle data up to 5 minutes old plus a probe, and no idle updates while offline.
- **Reusing `reboot_*` deferral columns:** one setting would control two different actions, which breaks settings rule 1.
- **Toast-only fallback (A):** the user gets no choice, even though the MB_YESNO path already works on every Windows device.
- **Treating "no helper" as "nobody signed in" (C):** force-closes apps on a signed-in user without warning.
## Corrections and checks after review (2026-12-13)
- `PROMPT_HOST_ENABLED_KINDS` is a per-kind list (`apps/api/src/services/promptHostConfig.ts` `parseEnabledPromptKinds`).
  Setting it to `update.apps@1` turns on only this kind; restart prompts stay on the legacy dialog. (An earlier note in
  this session said enabling it would switch restart prompts too: wrong.)
- Payload erasure: `software_update_gate` is not in `TYPE_SCOPED_TERMINAL_STRIP_KEYS` (only notify_user, pam notify and
  chat are), so the deadline and package list on the gate row survive completion. Keep it that way: no operator-typed
  text goes on the gate payload. Add a test that asserts the gate type has no strip keys.
- Result-triggered dispatch safety (new path: an agent result causes a SYSTEM script): the update script is built ONLY
  from the stored gate row's payload (package ids, names, folders) and the gate result's enum `reason`
  (`close_now` -> force, `idle`/`deadline`/`nobody_signed_in` -> force with graceful close, else wait); nothing else from
  the agent's result is used. The dispatch sets `createdBy`/`triggeredBy` to the technician who asked, so
  `commandClaimEligibility.ts` re-checks that person (active, `scripts.execute`) at delivery.
- Old agents: a pre-gate agent fails the command with `unknown command type: software_update_gate`
  (`agent/internal/heartbeat/heartbeat.go`). Wave 1 must handle that result by dispatching today's guarded Update (wait
  mode) and showing "Agent too old to ask the user; updating the usual way" in the Software tab.
- After postpones run out: no more questions. The agent waits silently for idle until the deadline, shows the
  5-minute warning, then updates. (The last prompt already says "This is the last postponement.")
- Known limit: someone watching a video looks idle to Windows. The prompt and the deadline still protect them, and the
  graceful close (CloseMainWindow, 60 s, then force) applies to idle runs as well as deadline runs.
- Migration filename: re-check the newest committed migration when wave 2 starts.
