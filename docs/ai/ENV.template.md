# ENV.template: every secret and setting, explained

Placeholders only. Never real values. Full list: `.env.example`. Fork-specific settings for self-built agents:

| Key | Needed for | Where to get it | If missing |
|---|---|---|---|
| `BINARY_SOURCE` | `local` = serve agent binaries from disk, signed by the deploy key | set by hand | `github`: upstream agents only |
| `AGENT_BINARY_DIR` | absolute path of the agent family exes + `breeze-agent.msi` | e.g. `/home/<user>/breeze-binaries/agent` | relative `./agent/bin` under apps/api |
| `VIEWER_BINARY_DIR` | absolute path of `breeze-viewer-windows.msi` | e.g. `/home/<user>/breeze-binaries/viewer` | Viewer download 404 |
| `BINARY_VERSION_FILE` | file holding the staged version | e.g. `/home/<user>/breeze-binaries/VERSION` | rows registered as `unknown`, agents refuse |
| `BREEZE_VERSION` | must equal the VERSION file in local mode | written by install-agent-build.sh | mismatch -> upstream GitHub fallback |
| `AGENT_AUTO_PROMOTE` | `true`: a publish becomes the fleet target at once | set by hand | defaults to true |
| `APP_ENCRYPTION_KEY` | encrypts the deploy signing key in the DB | generated at setup | key unreadable -> API boot fails in local mode |
| `BREEZE_TAMPER_PROTECTION_DEVICE_IDS` | agent tamper protection v1 (dev gate): comma-separated device ids | device page URL/id | off for every device |
| `BREEZE_PUBLISH_SSH` (technician PC) | `user@host` for publish-agent.sh | `internal/breeze-dev-vm.txt` | publish stops |

Where the real values live: `~/breeze/.env` on the server and `internal/` on the technician PC, both outside git
because this repo is public.
