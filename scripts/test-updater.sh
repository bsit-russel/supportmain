#!/usr/bin/env bash
# Tries scripts/updater.sh against a throwaway git repository and a pretend `docker`:
# a good update, a failed build, a failed start, a version that is not newer, and a request file.
# Run: bash scripts/test-updater.sh   (prints "updater tests passed" or stops at the first failure)
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/origin/scripts"
cat >"$T/bin/docker" <<DK
#!/bin/bash
echo "\$*" >>"$T/calls"
case "\$*" in
  info) exit 0;;
  *"exec -T db"*) head -c 3000 /dev/urandom | base64; exit 0;;
  "compose build") [ -f "$T/FAILBUILD" ] && { echo "build boom"; exit 1; }; exit 0;;
  "compose up -d") [ -f "$T/FAILUP" ] && exit 1; exit 0;;
esac
exit 0
DK
chmod +x "$T/bin/docker"; export PATH="$T/bin:$PATH"
cd "$T/origin"; git init -q -b main .; git config user.email t@t; git config user.name t
cp "$SRC/updater.sh" scripts/; echo 0.1.0 >VERSION; git add -A; git commit -qm one; git tag v0.1.0
echo 0.2.0 >VERSION; git commit -qam two; git tag v0.2.0
git clone -q "$T/origin" "$T/inst"; cd "$T/inst"; git checkout -q v0.1.0; echo POSTGRES_USER=x >.env
ok() { echo "  ok: $*"; }
status() { sed -n 's/.*"state":"\([a-z]*\)".*/\1/p' updater/out/status.json; }
valid_json() { python3 -c 'import json,sys;json.load(open(sys.argv[1]))' updater/out/status.json; }
req() { mkdir -p updater/in; echo "{\"runId\":\"11111111-2222-3333-4444-555555555555\",\"version\":\"$1\",\"requestedAt\":$(date +%s)}" >updater/in/request.json; }
touch "$T/FAILBUILD"; bash scripts/updater.sh --to 0.2.0 >/dev/null 2>&1 || true
[ "$(status)" = failed ] && [ "$(git describe --tags)" = v0.1.0 ] || { echo "build failure not handled"; exit 1; }; ok "failed build leaves 0.1.0"
rm "$T/FAILBUILD"; touch "$T/FAILUP"; bash scripts/updater.sh --to 0.2.0 >/dev/null 2>&1 || true
grep -q '"manual":true' updater/out/status.json && [ "$(cat VERSION)" = 0.1.0 ] || { echo "start failure not rolled back"; exit 1; }; ok "failed start rolls back"
! grep -q prune "$T/calls" || { echo "cleaned up after a failed update"; exit 1; }; ok "no cleanup after a failed update"
rm "$T/FAILUP"; bash scripts/updater.sh --to 0.1.0 >/dev/null 2>&1 || true
[ "$(status)" = failed ] || { echo "same version accepted"; exit 1; }; ok "refuses a version that is not newer"
req 0.2.0
bash scripts/updater.sh --request >/dev/null 2>&1
[ "$(status)" = succeeded ] && [ "$(cat VERSION)" = 0.2.0 ] && [ ! -e updater/in/request.json ] && ls backups/before-0.2.0-*.sql.gz >/dev/null \
  || { echo "good update failed"; exit 1; }; ok "good update from a request, with a backup"
grep -qx 'image prune -f' "$T/calls" && grep -qE '^builder prune -af --filter until=[0-9]+s$' "$T/calls" && ! grep -qE 'volume|system prune' "$T/calls" \
  || { echo "cleanup after an update is wrong"; exit 1; }; ok "cleans up old images and build cache, never volumes"
bash scripts/updater.sh --latest >/dev/null 2>&1 && [ "$(status)" = succeeded ] || { echo "--latest on the newest release should succeed quietly"; exit 1; }; ok "--latest when already up to date"
echo '{"runId":"x","version":"0.3.0; rm -rf /","requestedAt":1}' >updater/in/request.json; bash scripts/updater.sh --request >/dev/null 2>&1 || true
[ ! -e updater/in/request.json ] && [ "$(cat VERSION)" = 0.2.0 ] || { echo "bad request not ignored"; exit 1; }; ok "ignores a request that is not valid"
req 0.2.0; sed -i 's/"requestedAt":[0-9]*/"requestedAt":1/' updater/in/request.json; bash scripts/updater.sh --request >/dev/null 2>&1 || true
[ ! -e updater/in/request.json ] || { echo "old request kept"; exit 1; }; ok "ignores an old request"
ln -s ../../.env updater/in/request.json; bash scripts/updater.sh --request >/dev/null 2>&1 || true
[ ! -e updater/in/request.json ] && [ ! -L updater/in/request.json ] && grep -q POSTGRES_USER .env || { echo "a linked request was followed"; exit 1; }; ok "never follows a linked request"
# a release whose VERSION file disagrees with its tag
cd "$T/origin"; echo 0.3.0 >VERSION; git commit -qam three; git tag v0.3.1; git tag v0.3.0 HEAD~1 -f >/dev/null 2>&1 || true
git tag -d v0.3.0 >/dev/null 2>&1 || true; echo 0.2.5 >VERSION; git commit -qam off; git tag v0.4.0; cd "$T/inst"; git fetch -q origin --tags
bash scripts/updater.sh --to 0.4.0 >/dev/null 2>&1 || true
[ "$(status)" = failed ] && [ "$(cat VERSION)" = 0.2.0 ] && grep -q "not 0.4.0" updater/out/status.json || { echo "mismatched tag installed"; exit 1; }; ok "refuses a tag whose VERSION differs"
# failure text with quotes and odd characters still gives valid JSON
touch "$T/FAILBUILD"; cd "$T/origin"; echo 0.5.0 >VERSION; git commit -qam five; git tag v0.5.0; cd "$T/inst"
bash scripts/updater.sh --to 0.5.0 >/dev/null 2>&1 || true
valid_json || { echo "status.json is not valid JSON"; exit 1; }; ok "status.json stays valid JSON after a build failure"
rm "$T/FAILBUILD"
echo "updater tests passed"
