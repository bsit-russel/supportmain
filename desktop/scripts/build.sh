#!/usr/bin/env bash
# Builds the desktop app: scripts/build.sh linux|windows
#
# With SUPPORTMAIN_UPDATER_PUBKEY set, the app trusts updates signed with the matching key
# (see "Releasing" in the README). Signing is a separate step (scripts/sign.sh), so the
# private key is never there while other people's code runs. Without the public key this makes
# a test build that cannot update itself, which is fine for trying changes.
set -euo pipefail
cd "$(dirname "$0")/.."

target="${1:-}"
case "$target" in
  linux | windows) ;;
  *) echo "Usage: scripts/build.sh linux|windows" >&2; exit 2 ;;
esac

if [ -n "${SUPPORTMAIN_UPDATER_PUBKEY:-}" ]; then
  SUPPORTMAIN_UPDATER_PUBKEY="$(printf '%s' "$SUPPORTMAIN_UPDATER_PUBKEY" | tr -d '\r\n ')"
  export SUPPORTMAIN_UPDATER_PUBKEY
  echo "Building $target to accept updates signed with our key"
else
  unset SUPPORTMAIN_UPDATER_PUBKEY
  echo "No update public key given: building a test build that can't update itself" >&2
fi

npm run "build:$target"
