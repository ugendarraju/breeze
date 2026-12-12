#!/usr/bin/env bash
#
# install-agent-build.sh: server side of scripts/fork/publish-agent.sh. Runs on
# the Breeze host from ~/breeze-binaries/incoming-<version>/ (where
# publish-agent.sh uploads it). Not meant to be run by hand.
#
# Installs a verified fork agent build into AGENT_BINARY_DIR, points VERSION and
# BREEZE_VERSION at it (they must match, or binarySync falls back to the
# upstream GitHub release), restarts the API so binarySync registers and signs
# it, then checks the registration.
#
# Expects the one-time setup in ~/breeze/.env (see CUSTOMIZATIONS.md):
#   BINARY_SOURCE=local, AGENT_BINARY_DIR=<abs dir>, BINARY_VERSION_FILE=<abs file>

set -euo pipefail

VERSION="${1:?usage: install-agent-build.sh <version>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${BREEZE_ENV_FILE:-$HOME/breeze/.env}"
COMPOSE_DIR="${BREEZE_DIR:-$HOME/breeze}"
API_HEALTH="${BREEZE_API_HEALTH:-http://localhost:3001/health}"
COMPONENTS=(agent user-helper watchdog backup)

envval() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '"'"'"; }

[[ "$(envval BINARY_SOURCE)" == "local" ]] || { echo "BINARY_SOURCE is not local in $ENV_FILE; do the one-time setup first" >&2; exit 1; }
BIN_DIR="$(envval AGENT_BINARY_DIR)"
VERSION_FILE="$(envval BINARY_VERSION_FILE)"
[[ "$BIN_DIR" == /* && "$VERSION_FILE" == /* ]] || { echo "AGENT_BINARY_DIR and BINARY_VERSION_FILE must be absolute paths" >&2; exit 1; }

# 1. The upload must be intact and be the version we were asked to install.
cd "$HERE"
sha256sum -c --quiet SHA256SUMS
[[ "$(cat VERSION)" == "$VERSION" ]] || { echo "VERSION file says $(cat VERSION), expected $VERSION" >&2; exit 1; }

# 2. Agents refuse downgrades, so publishing an older or equal number only
#    strands the fleet. Refuse it here.
CURRENT="$(cat "$VERSION_FILE" 2>/dev/null || echo 0.0.0)"
if [[ "$CURRENT" == "$VERSION" || "$(printf '%s\n%s\n' "$CURRENT" "$VERSION" | sort -V | tail -1)" != "$VERSION" ]]; then
  echo "Refusing: $VERSION is not newer than the installed $CURRENT" >&2
  exit 1
fi

# 3. Keep the outgoing build, then swap each file in by rename.
#    Every file listed in SHA256SUMS is installed (windows always; linux with --with-linux).
mkdir -p "$BIN_DIR" "$(dirname "$BIN_DIR")/previous/$CURRENT"
for f in $(awk '{sub(/^\*/, "", $2); print $2}' SHA256SUMS); do
  [[ -f "$BIN_DIR/$f" ]] && cp -p "$BIN_DIR/$f" "$(dirname "$BIN_DIR")/previous/$CURRENT/"
  cp "$f" "$BIN_DIR/.$f.new" && mv -f "$BIN_DIR/.$f.new" "$BIN_DIR/$f"
  [[ "$f" == *linux* ]] && chmod 755 "$BIN_DIR/$f"
done
echo "$VERSION" > "$VERSION_FILE"

cp -p "$ENV_FILE" "$ENV_FILE.bak-agent-$CURRENT"
if grep -qE '^BREEZE_VERSION=' "$ENV_FILE"; then
  sed -i -E "s/^BREEZE_VERSION=.*/BREEZE_VERSION=$VERSION/" "$ENV_FILE"
else
  echo "BREEZE_VERSION=$VERSION" >> "$ENV_FILE"
fi

# 4. binarySync runs at API boot: restart and wait for health.
sudo systemctl restart breeze-api
for _ in $(seq 1 60); do curl -fsS "$API_HEALTH" >/dev/null 2>&1 && break; sleep 2; done
curl -fsS "$API_HEALTH" >/dev/null || { echo "API did not come back healthy; see: journalctl -u breeze-api -n 100" >&2; exit 1; }

# 5. Every component must be registered for this version, signed by the
#    per-deployment key, and promoted.
PG="$(docker compose --project-directory "$COMPOSE_DIR" ps -q postgres)"
ROWS="$(docker exec -i "$PG" psql -U breeze -d breeze -At -c \
  "select component||' '||(case when is_latest then 't' else 'f' end)||' '||coalesce(signing_key_id,'-') from agent_versions
   where version='$VERSION' and platform='windows' and architecture='amd64' order by component")"
echo "$ROWS"
PROMOTED='t'
[[ "$(envval AGENT_AUTO_PROMOTE)" == "false" ]] && PROMOTED='[tf]'
for c in "${COMPONENTS[@]}"; do
  grep -qE "^$c $PROMOTED deploy-" <<<"$ROWS" || { echo "Missing or unpromoted: $c $VERSION (journalctl -u breeze-api | grep binarySync)" >&2; exit 1; }
done
[[ "$PROMOTED" == 't' ]] || echo "AGENT_AUTO_PROMOTE=false: registered but not promoted. Promote with POST /agent-versions/promote (platform admin + MFA)."

rm -rf "$HERE"
echo "Published agent $VERSION. Machines update on their next heartbeat, subject to each org's update policy."
