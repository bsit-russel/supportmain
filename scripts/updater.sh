#!/usr/bin/env bash
# SupportMain updater. Moves an installation to a newer tagged release, safely.
#
#   bash scripts/updater.sh --request   do what updater/in/request.json asks (run by systemd when
#                                       the Updates page asks; the file only names a version, which
#                                       is checked here against git, so it can't make this run
#                                       anything else)
#   bash scripts/updater.sh --latest    update to the newest release tag (what install.sh --update uses)
#   bash scripts/updater.sh --to 1.2.3  update to one release
#
# Order: check the folder is clean and the version is newer, download the tag, dump the database
# (backups/, last three kept), build the new containers (the running ones stay up until it works),
# start them (this applies database migrations), wait until the API answers, then remove untagged old
# images and unused build cache. If a step fails it goes back to the previous release and says what
# to do. Your .env, database and volumes are never
# touched by an update.
#
# Folders: updater/in is the only place the API container can write (one request file, read as a
# plain file and never followed as a link); updater/out is written here and mounted read-only in the
# container (status.json for the Updates page, and the `installed` marker); .updater/ is private
# (update.log, the last deployed version, the lock). The only outgoing connection is git.
set -uo pipefail

# Run from a copy: this script's own file changes when the release is checked out.
if [ -z "${SM_UPDATER_COPY:-}" ]; then
  SM_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  tmp="$(mktemp)"; cp "${BASH_SOURCE[0]}" "$tmp"
  SM_UPDATER_COPY=1 SM_DIR="$SM_DIR" exec bash "$tmp" "$@"
fi
trap 'rm -f "$0"' EXIT

cd "$SM_DIR" || exit 1
IN="$SM_DIR/updater/in"; OUT="$SM_DIR/updater/out"; PRIV="$SM_DIR/.updater"
mkdir -p "$OUT" "$PRIV" "$SM_DIR/backups"; chmod 700 "$PRIV" "$SM_DIR/backups"; chmod 755 "$OUT"
LOG="$PRIV/update.log"
RUN_ID="manual"

# Only one update at a time (the service and a hand-run install.sh --update must not overlap).
exec 9>"$PRIV/lock"
flock -n 9 || { echo "Another update is already running." >&2; exit 1; }
# The backup service marks a restore in progress; an update must not restart it part-way.
if [ -e "$SM_DIR/backups/.restore-running" ]; then
  rm -f -- "$IN/request.json"
  echo "A backup is being restored. Update after it has finished." >&2; exit 1
fi

log() { printf '%s %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG" >&2; }
# Makes text safe inside a JSON string: control characters out, then \ " tab and newline escaped.
json() { printf '%s' "$1" | tr -d '\000-\010\013-\037\177' | sed -z 's/\\/\\\\/g;s/"/\\"/g;s/\t/ /g;s/\n/\\n/g'; }
report() { # report state step message manual
  local t="$OUT/.status.$$"
  printf '{"runId":"%s","state":"%s","step":"%s","message":"%s","manual":%s,"updatedAt":%s}\n' \
    "$RUN_ID" "$1" "$(json "$2")" "$(json "$3")" "${4:-false}" "$(date +%s)" >"$t" && mv -f "$t" "$OUT/status.json"
  chmod 644 "$OUT/status.json" 2>/dev/null || true
  log "[$1] $2 ${3:-}"
}
fail() { report failed "$1" "$2" "${3:-false}"; exit 1; }
trap 'report failed "Interrupted" "The update was stopped before it finished. Check the server (docker compose ps) before trying again." true; exit 1' INT TERM

# docker, with sudo only if this user cannot reach it directly
dk() { if docker info >/dev/null 2>&1; then docker "$@"; else sudo docker "$@"; fi; }
compose() { dk compose "$@"; }
ver_gt() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n1)" = "$1" ]; }

TARGET=""; QUIET_SAME=0
case "${1:-}" in
  --request)
    REQ="$IN/request.json"
    # Anything that is not a plain file (a link, folder, pipe) is removed and ignored.
    if [ -e "$REQ" ] || [ -L "$REQ" ]; then
      if [ ! -f "$REQ" ] || [ -L "$REQ" ]; then rm -rf -- "$REQ"; log "Removed a request that was not a plain file."; exit 0; fi
    else exit 0; fi
    body="$(head -c 2000 "$REQ")"; rm -f -- "$REQ"
    RUN_ID="$(printf '%s' "$body" | sed -n 's/.*"runId" *: *"\([0-9a-f-]\{36\}\)".*/\1/p' | head -n1)"
    TARGET="$(printf '%s' "$body" | sed -n 's/.*"version" *: *"\([0-9]\{1,4\}\.[0-9]\{1,4\}\.[0-9]\{1,4\}\)".*/\1/p' | head -n1)"
    asked="$(printf '%s' "$body" | sed -n 's/.*"requestedAt" *: *\([0-9]\{1,12\}\).*/\1/p' | head -n1)"
    [ -n "$RUN_ID" ] && [ -n "$TARGET" ] || { RUN_ID=manual; log "Ignored a request that was not valid."; exit 0; }
    if [ -z "$asked" ] || [ $(( $(date +%s) - asked )) -gt 600 ]; then log "Ignored an old request."; exit 0; fi
    ;;
  --latest)
    TARGET="$(git ls-remote --tags --refs origin 'v*' 2>/dev/null | sed -n 's#.*refs/tags/v\([0-9]\{1,4\}\.[0-9]\{1,4\}\.[0-9]\{1,4\}\)$#\1#p' | sort -V | tail -n1)"
    [ -n "$TARGET" ] || fail "Looking for releases" "No release was found in the repository."
    QUIET_SAME=1
    ;;
  --to)
    TARGET="${2:-}"
    [[ "$TARGET" =~ ^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$ ]] || { echo "Give a version like 1.2.3" >&2; exit 2; }
    ;;
  *) sed -n 2,19p "$0"; exit 2 ;;
esac

# What is really running: the last version this script finished deploying (if an earlier run was
# interrupted, the files on disk may already be the new ones while the containers are the old).
DEPLOYED="$PRIV/deployed"
if [ -f "$DEPLOYED" ]; then read -r CUR PREV <"$DEPLOYED"; else CUR="$(tr -d '[:space:]' <VERSION 2>/dev/null || echo 0.0.0)"; PREV="$(git rev-parse HEAD 2>/dev/null)"; fi
[ -n "${PREV:-}" ] && git rev-parse -q --verify "$PREV^{commit}" >/dev/null \
  || fail "Checking the folder" "This folder is not a git checkout, so it can't be updated here." true
TAG="v$TARGET"

report running "Checking" "Moving from $CUR to $TARGET."
if ! git diff --quiet HEAD -- 2>/dev/null || ! git diff --cached --quiet 2>/dev/null; then
  fail "Checking" "Files in $SM_DIR were changed by hand, so the update would overwrite them. Commit, stash or undo them (git status shows which), then try again." true
fi
if ! ver_gt "$TARGET" "$CUR"; then
  if [ "$QUIET_SAME" -eq 1 ]; then report succeeded "Checking" "Already on the newest release ($CUR)."; exit 0; fi
  fail "Checking" "$TARGET is not newer than the installed $CUR; nothing was changed."
fi

report running "Downloading $TAG" ""
depth=(); [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = true ] && depth=(--depth 1)
git fetch "${depth[@]}" origin "refs/tags/$TAG:refs/tags/$TAG" >>"$LOG" 2>&1 \
  || fail "Downloading $TAG" "Could not download $TAG from the repository (is the server online, and does the release exist?). Nothing was changed."
tagver="$(git show "refs/tags/$TAG:VERSION" 2>/dev/null | tr -d '[:space:]')"
[ "$tagver" = "$TARGET" ] || fail "Downloading $TAG" "The release $TAG says it is version '${tagver:-unknown}', not $TARGET, so it was not installed. Nothing was changed."

backup=""
if [ -f .env ]; then
  report running "Backing up the database" ""
  backup="$SM_DIR/backups/before-$TARGET-$(date +%Y%m%d-%H%M%S).sql.gz"
  if compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' 2>>"$LOG" | gzip >"$backup" && [ "$(stat -c %s "$backup")" -gt 200 ]; then
    chmod 600 "$backup"
    ls -1t "$SM_DIR"/backups/before-*.sql.gz 2>/dev/null | tail -n +4 | xargs -r rm -f
  else
    rm -f "$backup"
    fail "Backing up the database" "The database backup failed, so nothing was changed. Check that the database container is running (docker compose ps)." true
  fi
fi

# Puts the files and containers back on the previous release, and says honestly whether that worked.
BACK_OK=1
rollback() {
  report running "Going back to $CUR" "$1"
  git checkout -q "$PREV" >>"$LOG" 2>&1 || BACK_OK=0
  compose build >>"$LOG" 2>&1 || BACK_OK=0
  compose up -d >>"$LOG" 2>&1 || BACK_OK=0
}
back_text() {
  if [ "$BACK_OK" -eq 1 ]; then echo "It went back to $CUR."; else echo "Going back to $CUR also failed: the system may be half updated."; fi
}

report running "Switching to $TAG" ""
git checkout -q "refs/tags/$TAG" >>"$LOG" 2>&1 || fail "Switching to $TAG" "Could not switch the files to $TAG. Nothing was changed." false

report running "Building the new version" "The running system stays up while this happens (several minutes)."
build_from=$SECONDS
if ! compose build >>"$LOG" 2>&1; then
  detail="$(tail -n 5 "$LOG" | tr '\n' ' ')"
  rollback "The build failed."
  fail "Building the new version" "The build failed. $(back_text) The running system was not stopped. Last lines of the log: $detail" "$([ "$BACK_OK" -eq 1 ] && echo false || echo true)"
fi

report running "Starting the new version and updating the database" "Migrations run first; the desk is unavailable for a minute or so."
if ! compose up -d >>"$LOG" 2>&1; then
  rollback "The new version did not start."
  fail "Starting the new version" "The new version did not start (usually a database migration failed; see $LOG). $(back_text) The database backup is ${backup:-not made}; if the desk misbehaves, ask for help before restoring it." true
fi

report running "Waiting for the new version to answer" ""
ok=0
for _ in $(seq 1 60); do
  if compose exec -T api node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then ok=1; break; fi
  sleep 5
done
if [ "$ok" -ne 1 ]; then
  rollback "The new version did not answer in time."
  fail "Waiting for the new version to answer" "The new version did not answer within 5 minutes. $(back_text) The database may already have been changed by its migrations: backup ${backup:-not made}. See $LOG." true
fi

printf '%s %s\n' "$TARGET" "$(git rev-parse HEAD)" >"$DEPLOYED"
# Report first: the update is finished, so nothing that happens while cleaning up may mark it failed.
report succeeded "Finished" "Updated from $CUR to $TARGET."
trap - INT TERM
# Frees the disk space the old release took: its untagged old images, and any Docker build cache this
# update did not use. Never volumes. A failure here doesn't undo a finished update.
dk image prune -f >>"$LOG" 2>&1 || true
dk builder prune -af --filter "until=$((SECONDS - build_from + 60))s" >>"$LOG" 2>&1 || true
