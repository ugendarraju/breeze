# ROADMAP: scoped tasks, one per prompt

_Not filled yet (unknown): fill from the code and the owner's answers. Root CLAUDE.md and docs/agents/ hold the current detail._

Each item small enough for one chat, with what "done" means.

## Launch: hosted Breeze (planned 2026-12-23)
Goal: move off the dev VM to a public server on our own domain, ready for first paying customers.

Phase 1: owner decisions
- [ ] Pick the brand name and buy the domain (Cloudflare Registrar at cost, or Hostinger/Namecheap). Done when: domain owned, DNS managed where we can edit it.
- [ ] Pick the server: one VPS, 4 vCPU / 8 GB RAM / 80 GB+ disk, region near customers (India: Mumbai/Bangalore). Hetzner (cheapest, no India region), DigitalOcean (Bangalore) or Hostinger VPS (India, connector available). Done when: provider and size chosen with expected PC count.
- [ ] Pick a transactional email provider (Postmark, Resend or SES) on the new domain. Done when: invites and password resets send from it.

Phase 2: fixes before customers see it
- [ ] Breeze Assist tray icon on every PC: serve the official signed Assist MSI from its own folder + binarySync registers it at the manifest's version; user-helper promotes the icon (IsPromoted). Needs OK to download 3 official files. Done when: icon by the clock on PC-01 for a new user account. (docs/research/2026-12-13-fork-builds-vs-official-releases.md)
- [ ] Tamper protection for all: server default-on switch + opt-out list; agent 0.132.105 fixes the watchdog self-update stop marker; prove self-update, reboot and kill-alert under the lock on PC-01 first. Done when: locked PC-01 updates itself, then default switched on.
- [ ] MSI: build our own MSI (needs .NET SDK + WiX on this PC, licence check, optional code-signing certificate) or launch with the PowerShell install command only. Done when: decided, and Download Installer works or is hidden.
- [ ] Clean up dev leftovers: TEMP scripts on the server, test data. Done when: script library has no TEMP entries.

Phase 3: deploy
- [ ] DNS for app/api/portal/turn subdomains, real HTTPS certificates. Done when: all load over HTTPS on the domain.
- [ ] Deploy fork-dev with fresh production secrets and a new manifest-signing key (never the dev ones); TURN server for remote desktop. Done when: version parity across services and a remote desktop session works through TURN.
- [ ] Re-enroll PC-01 and the laptop against the new server (agents pin the old server's update key). Done when: both online on the new server.
- [ ] Backups (database daily + signing key kept offline) and uptime monitoring. Done when: a restore test succeeds.

Phase 4: before charging customers
- [ ] Terms of service and privacy policy (remote access and AI on customer PCs). Done when: published and linked at sign-up.
- [ ] Recovery runbook (server loss, key loss, locked PC). Done when: written in docs/runbooks.
- [ ] Pricing plans and billing set-up. Done when: a test customer can be billed.

## Next
- [ ] End-user update prompt: when open apps block an update, the user chooses close-and-update now, update when idle, or a time; forced at a technician-set deadline. Done when: tested on the laptop with OBS.
- [ ] App catalog v1 (after the prompt): catalog table + per-technician outcomes, auto-recorded from update/uninstall results, match by winget id instead of display name. Done when: 7-Zip/Linphone/OBS records fill in from real runs and matching no longer relies on names.

## Parked
- [ ] Remote desktop quality: PC-01 logs "OpenH264 library not available - placeholder encoder" (BUGS 2026-12-13); compare with TailRemote (P2P/Tailscale-only, AGPL) for ideas: HEVC, virtual display, remote unlock/UAC. Parked by owner 2026-12-23.

## Done (recent)
