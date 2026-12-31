#!/usr/bin/env bash
# SupportMain installer.
#
# Download this one file to the server and run it:
#   bash install.sh            install (asks a few questions)
#   bash install.sh --update   move to the newest release (scripts/updater.sh: backs up the database,
#                              builds, migrates, rolls back on failure), keeping your settings
#
# What it does: checks the programs it needs (offering to install them on Ubuntu/Debian),
# downloads SupportMain with git, writes the .env file with freshly generated secrets,
# starts the containers and prints the link to open the setup wizard in your browser.
#
# Privacy: it sends nothing anywhere except the downloads it names (git clone of the
# repository, and the package manager if you let it install programs). No telemetry.
# Secrets are written only to the .env file and a private install log (both permissions 600) and
# are never printed.
# (The one-time setup code, which only lets someone create the first admin, is shown.)
set -euo pipefail

REPO_URL="${SUPPORTMAIN_REPO:-https://github.com/bsit-russel/supportmain.git}"
BRANCH="${SUPPORTMAIN_BRANCH:-main}"
DEFAULT_DIR="${SUPPORTMAIN_DIR:-/opt/supportmain}"

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
die()  { printf '\n\033[31mStopped: %s\033[0m\n' "$*" >&2; exit 1; }

# Questions are read from the terminal, so a piped or unattended run stops instead of
# silently accepting every default.
[ -r /dev/tty ] || { echo "Run this script from a terminal (bash install.sh)." >&2; exit 1; }
exec 3</dev/tty

ask() { # ask "Question" "default" -> sets REPLY
  local prompt="$1" default="${2:-}" answer
  if [ -n "$default" ]; then read -r -u 3 -p "$prompt [$default]: " answer || true; REPLY="${answer:-$default}"
  else read -r -u 3 -p "$prompt: " answer || true; REPLY="$answer"; fi
}
yes_no() { # yes_no "Question" -> 0 for yes (default yes)
  local answer; read -r -u 3 -p "$1 [Y/n]: " answer || true
  case "${answer:-y}" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

# A random secret of the given length with at least 4 digits, 4 upper case, 4 lower case and
# 4 special characters. The specials are only - _ . ~ because the database password is placed
# inside a connection address, where characters such as @ : / # $ would break it.
secret() {
  local len="${1:-64}" out=""
  while :; do
    out="$(LC_ALL=C tr -dc 'A-Za-z0-9_.~-' </dev/urandom | head -c "$len" || true)"
    [ "${#out}" -eq "$len" ] || continue
    [ "$(printf %s "$out" | tr -cd '0-9' | wc -c)" -ge 4 ] || continue
    [ "$(printf %s "$out" | tr -cd 'A-Z' | wc -c)" -ge 4 ] || continue
    [ "$(printf %s "$out" | tr -cd 'a-z' | wc -c)" -ge 4 ] || continue
    [ "$(printf %s "$out" | tr -cd '_.~-' | wc -c)" -ge 4 ] || continue
    printf %s "$out"; return
  done
}

SUDO=""
if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi

docker_cmd() { if docker info >/dev/null 2>&1; then docker "$@"; else $SUDO docker "$@"; fi; }
compose() { docker_cmd compose "$@"; }

detect_ip() {
  local ip=""
  ip="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -n1 || true)"
  [ -n "$ip" ] || ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  printf %s "${ip:-127.0.0.1}"
}

# A private record of the generated secrets, so an admin can find them again (for example the
# database password if a new .env is ever needed). Appended to on every run, never shown on screen,
# readable by its owner only, and ignored by git and by the container build (.env.* patterns).
install_log() { # install_log "NAME=value" ...
  local f="$INSTALL_DIR/.env.install.log"
  [ -f "$f" ] || { : >"$f"; chmod 600 "$f"; }
  printf '%s\n' "$@" >>"$f"
}

# Reads one value from .env without running it as shell code.
env_value() { sed -n "s/^$1=//p" "${INSTALL_DIR}/.env" 2>/dev/null | tail -n1 | tr -d '\r'; }

# ---------------------------------------------------------------- 1. required programs
check_programs() {
  say "Checking what is needed"
  local missing=() need_docker=0
  command -v git >/dev/null     || missing+=(git)
  command -v openssl >/dev/null || missing+=(openssl)
  command -v curl >/dev/null    || missing+=(curl)
  if ! command -v docker >/dev/null; then need_docker=1
  elif ! docker_cmd compose version >/dev/null 2>&1; then need_docker=1; fi

  if [ "${#missing[@]}" -eq 0 ] && [ "$need_docker" -eq 0 ]; then note "Everything needed is installed."; return; fi

  note "Missing: ${missing[*]:-} $([ "$need_docker" -eq 1 ] && echo 'docker (with the compose plugin)')"
  note "SupportMain needs: git, openssl, curl, Docker Engine and the Docker Compose plugin."
  if command -v apt-get >/dev/null && [ -r /etc/os-release ] && grep -qiE 'ubuntu|debian' /etc/os-release; then
    local packages=("${missing[@]}")
    if [ "$need_docker" -eq 1 ]; then
      if command -v docker >/dev/null; then packages+=(docker-compose-v2)   # Docker already here: add only Compose
      else packages+=(docker.io docker-compose-v2); fi
    fi
    if yes_no "Install ${packages[*]} now with apt?"; then
      $SUDO apt-get update
      $SUDO apt-get install -y "${packages[@]}" || die "apt could not install ${packages[*]}. On Debian or older Ubuntu follow https://docs.docker.com/engine/install/ and run this script again."
      command -v systemctl >/dev/null && $SUDO systemctl enable --now docker || true
    else
      die "install ${packages[*]} yourself (sudo apt-get install ${packages[*]}), then run this script again."
    fi
  else
    die "install the programs listed above with your system's package manager (Docker: https://docs.docker.com/engine/install/), then run this script again."
  fi
  command -v docker >/dev/null || die "Docker is still not available."
  docker_cmd compose version >/dev/null 2>&1 || die "The Docker Compose plugin is still not available."
}

check_resources() {
  local free_mb mem_mb
  free_mb="$(df -Pm "$(dirname "$INSTALL_DIR")" 2>/dev/null | awk 'NR==2{print $4}' || echo 0)"
  mem_mb="$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)"
  [ "${free_mb:-0}" -ge 6000 ] || note "Warning: only ${free_mb} MB of free disk space; about 6000 MB is advised."
  [ "${mem_mb:-0}" -ge 3500 ] || note "Warning: ${mem_mb} MB of memory; about 4 GB is advised (the virus scanner alone uses about 1.5 GB)."
}

# ---------------------------------------------------------------- 2. update mode
update() {
  [ -d "$INSTALL_DIR/.git" ] || die "no installation found in $INSTALL_DIR."
  cd "$INSTALL_DIR"
  say "Updating SupportMain"
  local runner="scripts/updater.sh" tmp=""
  # The updater is part of the release, so use the installed copy; an installation from before
  # releases existed fetches it once from the repository's main branch (without touching the files).
  if [ ! -f "$runner" ]; then
    git fetch --depth 1 origin "$BRANCH" || die "could not download the updater."
    tmp="$(mktemp)"; git show FETCH_HEAD:scripts/updater.sh >"$tmp" || die "could not read the updater."
    runner="$tmp"
  fi
  SM_UPDATER_COPY="${tmp:+1}" SM_DIR="$INSTALL_DIR" bash "$runner" --latest \
    || die "the update did not finish. The message above says what to do; nothing in your settings or database was removed."
  [ -z "$tmp" ] || rm -f "$tmp"
  install_updater_service
  say "Done. Open the desk to carry on."
  exit 0
}

# Runs a command as the folder's owner (the updater service runs as them, not as root).
as_owner() {
  local owner="$1"; shift
  if [ "$(id -u)" -eq 0 ]; then runuser -u "$owner" -- "$@"; else sudo -u "$owner" "$@"; fi
}

# The small service that lets super admins press Update now in Settings, Admin, Updates: a
# systemd "path" unit that starts scripts/updater.sh when the API drops a request file in
# ./updater/in. The API container never gets Docker or host access, and cannot write where the
# updater writes (./updater/out is mounted read-only in it). Skipped (and the page says to use this
# script) where systemd, or Docker access for the folder's owner, is missing.
install_updater_service() {
  local owner unit_dir
  owner="$(stat -c %U "$INSTALL_DIR")"
  mkdir -p "$INSTALL_DIR/updater/in" "$INSTALL_DIR/updater/out" 2>/dev/null || $SUDO mkdir -p "$INSTALL_DIR/updater/in" "$INSTALL_DIR/updater/out"
  $SUDO chown -R "$owner" "$INSTALL_DIR/updater"
  # The API container writes here (as uid 1000) and the updater, as the owner, takes the
  # request away. Nobody else on the server needs it.
  $SUDO chown "1000:$(id -g "$owner")" "$INSTALL_DIR/updater/in"
  $SUDO chmod 770 "$INSTALL_DIR/updater/in"
  chmod 755 "$INSTALL_DIR/updater" "$INSTALL_DIR/updater/out" 2>/dev/null || $SUDO chmod 755 "$INSTALL_DIR/updater" "$INSTALL_DIR/updater/out"
  $SUDO rm -f "$INSTALL_DIR/updater/out/installed"
  command -v systemctl >/dev/null 2>&1 || { note "No systemd here: updates are run with 'bash scripts/install.sh --update'."; return 0; }
  if [ "$owner" = "root" ]; then
    note "$INSTALL_DIR belongs to root, so Update now is off: use 'bash scripts/install.sh --update'. (Install as a normal user to switch it on.)"
    return 0
  fi
  if ! as_owner "$owner" docker info >/dev/null 2>&1; then
    if yes_no "$owner cannot use Docker yet. Add them to the docker group so Update now works (it gives them control of this server's containers)?"; then
      $SUDO usermod -aG docker "$owner" || { note "Could not change the group."; return 0; }
    else
      note "Update now stays off; use 'bash scripts/install.sh --update'."; return 0
    fi
  fi
  unit_dir=/etc/systemd/system
  $SUDO tee "$unit_dir/supportmain-updater.service" >/dev/null <<UNIT
[Unit]
Description=SupportMain updater (runs when Settings, Admin, Updates asks)
[Service]
Type=oneshot
User=$owner
WorkingDirectory=$INSTALL_DIR
ExecStart=/bin/bash $INSTALL_DIR/scripts/updater.sh --request
UNIT
  $SUDO tee "$unit_dir/supportmain-updater.path" >/dev/null <<UNIT
[Unit]
Description=Watches for a SupportMain update request
[Path]
PathExists=$INSTALL_DIR/updater/in/request.json
Unit=supportmain-updater.service
[Install]
WantedBy=multi-user.target
UNIT
  if $SUDO systemctl daemon-reload && $SUDO systemctl enable --now supportmain-updater.path; then
    as_owner "$owner" touch "$INSTALL_DIR/updater/out/installed"
    note "Update now is switched on for super admins (Settings, Admin, Updates)."
  else
    note "Could not start the updater service; use 'bash scripts/install.sh --update' instead."
  fi
}

# ---------------------------------------------------------------- 3. questions and .env
write_env() {
  local ip tz
  ip="$(detect_ip)"
  tz="$( (timedatectl show -p Timezone --value 2>/dev/null) || true)"
  [ -n "$tz" ] || tz="Africa/Johannesburg"

  say "A few questions"
  note "SupportMain needs three web addresses (names, not IP addresses): one for the agent desk,"
  note "one for the customer portal and one for the knowledge base. They must point at this"
  note "server (this server's address is $ip). Use real DNS names, or add them to each"
  note "computer's hosts file for a test."
  ask "Agent desk address" "desk.example.test"; DESK_HOST="$REPLY"
  ask "Customer portal address" "portal.example.test"; PORTAL_HOST="$REPLY"
  ask "Knowledge base address" "kb.example.test"; KB_HOST="$REPLY"
  for h in "$DESK_HOST" "$PORTAL_HOST" "$KB_HOST"; do
    printf %s "$h" | grep -Eq '^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$' || die "'$h' is not a valid name (use names such as desk.example.com, not IP addresses)."
  done
  { [ "$DESK_HOST" != "$PORTAL_HOST" ] && [ "$DESK_HOST" != "$KB_HOST" ] && [ "$PORTAL_HOST" != "$KB_HOST" ]; } || die "the three addresses must all be different."
  ask "Time zone (for business hours and reports)" "$tz"; TZ_NAME="$REPLY"
  { printf %s "$TZ_NAME" | grep -Eq '^[A-Za-z0-9_+/-]+$' && ! printf %s "$TZ_NAME" | grep -q '\.\.' && [ -f "/usr/share/zoneinfo/$TZ_NAME" ]; } || die "'$TZ_NAME' is not a time zone name (for example Africa/Johannesburg)."

  say "Writing the settings file"
  local pg_pass app_pass mfa_key tmp
  pg_pass="$(secret 64)"; app_pass="$(secret 64)"; mfa_key="$(openssl rand -base64 32)"
  [ -n "$pg_pass" ] && [ -n "$app_pass" ] && [ -n "$mfa_key" ] || die "could not generate the secrets."
  install_log "" "# $(date '+%Y-%m-%d %H:%M:%S') install.sh generated these (also in .env)" \
    "POSTGRES_PASSWORD=$pg_pass" "APP_DB_PASSWORD=$app_pass" "MFA_ENCRYPTION_KEY=$mfa_key"
  tmp="$(mktemp "$INSTALL_DIR/.env.XXXXXX")"   # created readable by you only
  trap 'rm -f "$tmp"' EXIT
  cat >"$tmp" <<EOF
# Written by install.sh. Contains secrets: keep it private and never commit it.
APP_TIME_ZONE=$TZ_NAME

DESK_HOST=$DESK_HOST
PORTAL_HOST=$PORTAL_HOST
KB_HOST=$KB_HOST
# internal = the web server's own certificates (browsers show a warning); real certificates
# are chosen in the setup wizard. Everything is always served over https only.
CADDY_TLS_MODE=internal

POSTGRES_USER=supportmain
POSTGRES_PASSWORD=$pg_pass
POSTGRES_DB=supportmain
APP_DB_PASSWORD=$app_pass

# Encrypts authenticator-app and wizard secrets: 32 random bytes in base64 (the format is fixed).
# Back this file up: a lost or changed key makes saved authenticators unreadable.
MFA_ENCRYPTION_KEY=$mfa_key

MAX_ATTACHMENT_MB=25
EOF
  mv "$tmp" "$INSTALL_DIR/.env"; trap - EXIT
  chmod 600 "$INSTALL_DIR/.env"
  note "Wrote $INSTALL_DIR/.env (permissions 600). The generated secrets are also recorded in"
  note "$INSTALL_DIR/.env.install.log (readable only by you); they are not shown on screen."
}

# Web push keys need the built image, so they are added after the first build.
add_push_keys() {
  [ -n "$(env_value VAPID_PUBLIC_KEY)" ] && return
  say "Creating the keys for browser alerts"
  local keys pub priv
  keys="$(compose run --rm --no-deps -T --entrypoint node api -e "const k=require('web-push').generateVAPIDKeys();console.log(k.publicKey+' '+k.privateKey)" 2>/dev/null | tail -n1 || true)"
  pub="${keys%% *}"; priv="${keys##* }"
  if [ -z "$pub" ] || [ "$pub" = "$keys" ]; then note "Could not create them; browser alerts stay off (see .env.example to add them later)."; return; fi
  local tmp; tmp="$(mktemp .env.XXXXXX)"
  { grep -vE '^(VAPID_PUBLIC_KEY|VAPID_PRIVATE_KEY|VAPID_SUBJECT)=' .env || true
    echo "VAPID_PUBLIC_KEY=$pub"; echo "VAPID_PRIVATE_KEY=$priv"; echo "VAPID_SUBJECT=https://$(env_value DESK_HOST)"; } >"$tmp"
  mv "$tmp" .env; chmod 600 .env
  install_log "VAPID_PUBLIC_KEY=$pub" "VAPID_PRIVATE_KEY=$priv"
}

# ---------------------------------------------------------------- main
UPDATE=0
for arg in "$@"; do
  case "$arg" in
    --update) UPDATE=1 ;;
    -h|--help) sed -n 2,17p "$0"; exit 0 ;;
    *) die "unknown option '$arg' (try --help)" ;;
  esac
done

say "SupportMain installer"
ask "Install into this folder" "$DEFAULT_DIR"; INSTALL_DIR="$REPLY"

check_programs
[ "$UPDATE" -eq 1 ] && update
check_resources

if [ -d "$INSTALL_DIR/.git" ]; then
  say "SupportMain is already downloaded in $INSTALL_DIR"
else
  say "Downloading SupportMain"
  parent="$(dirname "$INSTALL_DIR")"
  if [ ! -w "$INSTALL_DIR" ] && { [ -e "$INSTALL_DIR" ] || [ ! -w "$parent" ]; }; then
    $SUDO mkdir -p "$INSTALL_DIR"; $SUDO chown "$(id -u):$(id -g)" "$INSTALL_DIR"
  fi
  mkdir -p "$INSTALL_DIR"
  [ -z "$(ls -A "$INSTALL_DIR")" ] || die "$INSTALL_DIR exists and is not empty."
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi
cd "$INSTALL_DIR"

if [ -f .env ]; then
  say "A settings file already exists"
  if yes_no "Keep it (recommended)?"; then
    :
  else
    if docker_cmd volume ls -q | grep -qx 'supportmain_db-data'; then
      die "this server already holds a SupportMain database. New passwords and a new encryption key would lock you out of it and make saved authenticators, the Microsoft secret and certificates unreadable. Keep the existing .env (the old keys are also in .env.install.log), or remove everything first (docker compose down -v, which deletes all data)."
    fi
    cp .env ".env.backup.$(date +%Y%m%d%H%M%S)"; chmod 600 .env.backup.* || true
    note "The old file was kept as a backup next to it."
    write_env
  fi
else
  write_env
fi
DESK_HOST="$(env_value DESK_HOST)"; PORTAL_HOST="$(env_value PORTAL_HOST)"; KB_HOST="$(env_value KB_HOST)"
[ -n "$DESK_HOST" ] || die "DESK_HOST is missing from $INSTALL_DIR/.env."

mkdir -p updater/in updater/out; chmod 755 updater updater/out   # shared with the API container (software updates); install_updater_service sets updater/in
mkdir -p backups; chmod 700 backups   # made here so it belongs to you, not to Docker

say "Building and starting SupportMain (the first build takes several minutes)"
compose build
add_push_keys
compose up -d || die "the containers did not start. Look at: cd '$INSTALL_DIR' && docker compose logs migrate api"

install_updater_service

say "Waiting for it to start"
ok=0
for _ in $(seq 1 90); do
  if compose exec -T api node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then ok=1; break; fi
  sleep 5
done
[ "$ok" -eq 1 ] || die "the API did not answer in time. Look at: cd $INSTALL_DIR && docker compose logs api"

IP="$(detect_ip)"
CODE="$(compose logs api 2>&1 | sed -n 's/.*enter this setup code: *//p' | tail -n1 | tr -d '\r' || true)"

say "SupportMain is running"
echo
echo "  1. Make sure these names point at this server ($IP) in DNS, or add this line to the hosts file"
echo "     of the computer you browse from:"
echo "         $IP  $DESK_HOST $PORTAL_HOST $KB_HOST"
echo
echo "  2. Open the setup in your browser (everything is https only; with the web server's own"
echo "     certificate your browser shows a warning until you choose a real one in the wizard):"
echo
echo "         https://$DESK_HOST"
echo
if [ -n "$CODE" ]; then
  echo "  3. Enter this one-time setup code to create the first administrator:"
  echo "         $CODE"
else
  echo "  3. Enter the one-time setup code, found with:"
  echo "         cd $INSTALL_DIR && docker compose logs api | grep 'setup code'"
fi
echo
echo "  Then follow Admin, Setup for the site address, mail and Microsoft sign-in."
echo "  Update later with:  bash $INSTALL_DIR/scripts/install.sh --update"
echo "  Back up $INSTALL_DIR/.env (and keep .env.install.log safe): they hold the keys that protect"
echo "  saved authenticators and the database. Anyone who can read them has full access."
echo
