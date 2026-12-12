#!/usr/bin/env bash
#
# publish-agent.sh: build this fork's Windows agent family and publish it to a
# Breeze server running BINARY_SOURCE=local, so enrolled machines pick it up
# through Breeze's own auto-update.
#
#   scripts/fork/publish-agent.sh <version> [--build-only] [--with-linux]
#
#   <version>     Plain X.Y.Z, higher than every agent version already on the
#                 fleet (agents never auto-downgrade). Fork scheme: the upstream
#                 base minor with patch 101+ (0.132.101, 0.132.102, ...), so a
#                 fork build never shares a number with an upstream release.
#   --build-only  Build and checksum into dist/fork-agent/<version>/, upload nothing.
#   --with-linux  Also build linux amd64/arm64 agent, watchdog and backup. Off by default
#                 until a Linux machine has been tested. macOS is not built: the macOS
#                 updater refuses binaries without an Apple Developer ID signature.
#
# Environment (keep real values out of the repo, e.g. in internal/):
#   BREEZE_PUBLISH_SSH   ssh target, e.g. breeze@<server>   (required unless --build-only)
#   BREEZE_PUBLISH_KEY   ssh private key path               (default ~/.ssh/breeze_dev)
#
# Trust: nothing is signed here and no key leaves the server. The server signs
# each registered binary's update manifest with its per-deployment Ed25519 key
# (binarySync.ts registerLocalBinaries -> manifestSigning.ts); agents pin that
# key from the heartbeat and verify every update against it.
#
# The .syso resource files are re-stamped with the version and are gitignored.
# Never commit them.

set -euo pipefail

VERSION="${1:-}"
BUILD_ONLY=0
WITH_LINUX=0
for arg in "${@:2}"; do
  case "$arg" in
    --build-only) BUILD_ONLY=1 ;;
    --with-linux) WITH_LINUX=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: $0 <X.Y.Z> [--build-only]" >&2
  exit 2
fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
AGENT="$REPO/agent"
OUT="$REPO/dist/fork-agent/$VERSION"
WINRES="${GO_WINRES:-$(command -v go-winres || echo "$HOME/go/bin/go-winres")}"

[[ -x "$WINRES" || -x "$WINRES.exe" ]] || { echo "go-winres not found: go install github.com/tc-hib/go-winres@v0.3.3" >&2; exit 1; }
[[ -n "${BREEZE_ALLOWED_HOSTS:-}" ]] && { echo "BREEZE_ALLOWED_HOSTS must be unset for a self-host build" >&2; exit 1; }

if [[ -n "$(git -C "$REPO" status --porcelain -- agent ':!agent/cmd/*/rsrc_windows_*.syso')" ]]; then
  echo "WARNING: agent/ has uncommitted changes; the build will include them." >&2
fi

# 1. Re-stamp the Windows resources (VERSIONINFO, manifest, icon), mirroring
#    agent/Makefile build-winres and release.yml.
stamp() { # <cmd dir> <product name> <original filename> [extra go-winres args...]
  local dir="$1" name="$2" file="$3"; shift 3
  (cd "$AGENT/resources" && "$WINRES" simply --arch amd64 --no-suffix --icon icon.ico \
    --file-version "$VERSION" --product-version "$VERSION" \
    --product-name "$name" --file-description "$name" \
    --copyright "Copyright (c) Breeze RMM" --original-filename "$file" \
    "$@" --out "../cmd/$dir/rsrc_windows_amd64.syso")
}
stamp breeze-agent       "Breeze RMM Agent"         breeze-agent.exe       --manifest gui --admin
stamp breeze-user-helper "Breeze RMM User Helper"   breeze-user-helper.exe --manifest gui
stamp breeze-watchdog    "Breeze RMM Watchdog"      breeze-watchdog.exe
stamp breeze-backup      "Breeze RMM Backup Helper" breeze-backup.exe

# 2. Build through the edition-aware driver (self-host, like release.yml).
rm -rf "$OUT" && mkdir -p "$OUT"
build() { # <component> <goos> <goarch> [--windowsgui]
  local ext=""; [[ "$2" == windows ]] && ext=".exe"
  bash "$AGENT/scripts/build-edition.sh" --edition self-host --component "$1" \
    --goos "$2" --goarch "$3" --version "$VERSION" "${@:4}" \
    --out "$OUT/breeze-$1-$2-$3$ext"
}
build agent windows amd64
build user-helper windows amd64 --windowsgui
build watchdog windows amd64
build backup windows amd64
if [[ $WITH_LINUX -eq 1 ]]; then
  for arch in amd64 arm64; do
    for c in agent watchdog backup; do build "$c" linux "$arch"; done
  done
fi

echo "$VERSION" > "$OUT/VERSION"
(cd "$OUT" && sha256sum breeze-* > SHA256SUMS)
echo "Built $VERSION:" && cat "$OUT/SHA256SUMS"

[[ $BUILD_ONLY -eq 1 ]] && exit 0

# 3. Upload and install on the server.
: "${BREEZE_PUBLISH_SSH:?set BREEZE_PUBLISH_SSH=user@host}"
KEY="${BREEZE_PUBLISH_KEY:-$HOME/.ssh/breeze_dev}"
SSH=(ssh -i "$KEY" -o ConnectTimeout=15 "$BREEZE_PUBLISH_SSH")
STAGE="breeze-binaries/incoming-$VERSION"

"${SSH[@]}" "rm -rf ~/$STAGE && mkdir -p ~/$STAGE"
scp -i "$KEY" -q "$OUT"/* "$BREEZE_PUBLISH_SSH:$STAGE/"
# Strip CRs: with core.autocrlf the working copy may have Windows line endings.
tr -d '\r' < "$REPO/scripts/fork/install-agent-build.sh" | "${SSH[@]}" "cat > ~/$STAGE/install-agent-build.sh"
"${SSH[@]}" "bash ~/$STAGE/install-agent-build.sh $VERSION"
