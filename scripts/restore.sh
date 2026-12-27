#!/usr/bin/env bash
# Restores a SupportMain backup on this server, over whatever is here now.
#   bash scripts/restore.sh                 lists the backups in ./backups
#   bash scripts/restore.sh <file.smbk>     restores one (from ./backups or anywhere else)
# On a new server, install SupportMain first (scripts/install.sh), then run this.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env ] || { echo "No .env here: install SupportMain first (bash scripts/install.sh)."; exit 1; }
dk() { if docker info >/dev/null 2>&1; then docker "$@"; else sudo docker "$@"; fi; }

if [ $# -eq 0 ]; then
  echo "Backups in $(pwd)/backups:"
  ls -1 backups/supportmain-*.smbk 2>/dev/null || echo "  none"
  echo "Restore one with: bash scripts/restore.sh backups/<file>"
  exit 0
fi

file="$1"
[ -f "$file" ] || { echo "There is no file $file"; exit 1; }
name="$(basename "$file")"
mkdir -p backups 2>/dev/null || true
if [ ! "$file" -ef "backups/$name" ]; then
  echo "Copying $name into the backups folder..."
  cp "$file" "backups/$name" 2>/dev/null || sudo cp "$file" "backups/$name"
fi

echo
echo "This replaces everything in SupportMain with the contents of $name."
echo "Anything added since that backup is removed, and everyone has to sign in again."
read -r -p "Type RESTORE to go ahead: " answer
[ "$answer" = "RESTORE" ] || { echo "Nothing was changed."; exit 1; }
mail_flag=""
read -r -p "Is the old server still running? If so, email is switched off here (y/N): " old
case "$old" in [yY]*) mail_flag="--mail-off" ;; esac

# Never alongside a software update (the same lock as scripts/updater.sh).
mkdir -p .updater
exec 9>.updater/lock
flock -n 9 || { echo "An update is running. Try again when it has finished."; exit 1; }

dk compose build
dk compose up -d --wait db
echo "Stopping the desk while it is restored..."
dk compose stop api worker backup
# Whatever happens, start everything again.
trap 'echo "Starting SupportMain..."; dk compose up -d 9>&-' EXIT
dk compose run --rm --no-deps backup node dist/backup/cli.js restore "/data/backups/$name" $mail_flag
echo "Restore finished."
echo "Check who has access: people, roles and passwords are as they were when the backup was made."
