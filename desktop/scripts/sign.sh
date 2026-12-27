#!/usr/bin/env bash
# Signs built installers with the update key and proves each signature against the public key
# the app was built with: scripts/sign.sh <version> <file>...
#
# Needs TAURI_SIGNING_PRIVATE_KEY, TAURI_SIGNING_PRIVATE_KEY_PASSWORD and
# SUPPORTMAIN_UPDATER_PUBKEY, the desktop app's npm packages and minisign. A key pair that
# doesn't match would give apps that can never update, so it stops here.
set -euo pipefail

version="${1:?Usage: scripts/sign.sh <version> <file>...}"
shift
: "${TAURI_SIGNING_PRIVATE_KEY:?}" "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:?}" "${SUPPORTMAIN_UPDATER_PUBKEY:?}"
desktop="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
printf '%s' "$SUPPORTMAIN_UPDATER_PUBKEY" | tr -d '\r\n ' | base64 -d > "$tmp/key.pub"

for file in "$@"; do
  file="$(cd "$(dirname "$file")" && pwd)/$(basename "$file")"
  (cd "$desktop" && npx --no-install tauri signer sign --app-version "$version" "$file" > /dev/null)
  base64 -d "$file.sig" > "$tmp/file.sig"
  minisign -V -q -p "$tmp/key.pub" -x "$tmp/file.sig" -m "$file" || {
    echo "The signature of $(basename "$file") doesn't match UPDATER_PUBKEY. Are the key and the public key a pair?" >&2
    exit 1
  }
  grep -q "version:$version\$" "$tmp/file.sig" || {
    echo "The signature of $(basename "$file") doesn't name version $version." >&2
    exit 1
  }
  echo "Signed and checked $(basename "$file")"
done
