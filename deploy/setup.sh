#!/usr/bin/env bash
# Thokly: first-time server setup (Ubuntu 22.04 / 24.04). Run from the unpacked release folder:
#   sudo bash deploy/setup.sh ~/launch-values.env
# Safe to run again (e.g. after correcting a value): it backs up and keeps the database and the existing ops logins.
set -euo pipefail

VALUES="${1:-}"
APP=/opt/thokly
DATA=$APP/data
NODE=/usr/bin/node # the systemd unit and the backup cron run this one
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
TEST_MODE="${THOKLY_SETUP_TEST:-0}" # 1 = inside a test container without systemd

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[31mSetup stopped: %s\033[0m\n' "$*" >&2; exit 1; }
trap 'printf "\n\033[31mSetup stopped: the step above failed (see its message). Fix it and run the setup again; it is safe to repeat.\033[0m\n" >&2' ERR

[ "$(id -u)" -eq 0 ] || fail "run it with sudo:  sudo bash deploy/setup.sh ~/launch-values.env"
[ -n "$VALUES" ] && [ -f "$VALUES" ] || fail "give the filled-in values file:  sudo bash deploy/setup.sh ~/launch-values.env  (copy deploy/launch-values.example to start)"
VALUES="$(cd "$(dirname "$VALUES")" && pwd)/$(basename "$VALUES")"
[ -f "$SRC/src/server.js" ] || fail "run this from the unpacked Thokly release (deploy/setup.sh inside it)."
command -v apt-get >/dev/null || fail "this script is for Ubuntu/Debian servers (apt-get not found)."
export DEBIAN_FRONTEND=noninteractive

# A new server installs its own updates in the first minutes and holds apt's lock meanwhile: wait for it instead of failing.
apt_update() {
  local out i
  for i in $(seq 1 60); do
    if out="$(apt-get update -qq 2>&1)"; then return 0; fi
    case "$out" in
      *"Could not get lock"* | *"is another process using it"*)
        if [ "$i" = 1 ]; then echo "The server is installing its own updates; waiting for them to finish (up to 10 minutes)..."; fi
        ;;
      *)
        printf '%s\n' "$out" >&2
        return 1
        ;;
    esac
    sleep 10
  done
  printf '%s\n' "$out" >&2
  return 1
}

say "1/9 Basic packages and India time zone"
if [ "$TEST_MODE" != 1 ] && command -v cloud-init >/dev/null; then
  echo "Waiting for the server's first-boot setup to finish..."
  timeout 900 cloud-init status --wait >/dev/null 2>&1 || true
fi
mkdir -p /etc/apt/apt.conf.d
printf 'DPkg::Lock::Timeout "600";\n' >/etc/apt/apt.conf.d/99thokly
apt_update
apt-get install -y -qq ca-certificates curl gnupg tar tzdata cron >/dev/null
if [ "$TEST_MODE" != 1 ] && command -v timedatectl >/dev/null; then timedatectl set-timezone Asia/Kolkata; else ln -sf /usr/share/zoneinfo/Asia/Kolkata /etc/localtime; echo Asia/Kolkata >/etc/timezone; fi

say "2/9 Node.js 22"
node_ok() { [ -x "$NODE" ] && "$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=16)?0:1)'; }
if ! node_ok; then
  NS_SCRIPT="$(mktemp)"
  curl -fsSL --retry 3 https://deb.nodesource.com/setup_22.x -o "$NS_SCRIPT" \
    || fail "could not download the Node.js 22 installer from deb.nodesource.com. Check the server's internet connection and that its clock is right (run: timedatectl), then run the setup again."
  bash "$NS_SCRIPT" >/var/log/thokly-nodesource.log 2>&1 \
    || { tail -15 /var/log/thokly-nodesource.log >&2; fail "the Node.js 22 installer failed (its last lines are above; full log in /var/log/thokly-nodesource.log). If they mention a lock, the server is still installing its own updates: wait 10 minutes. Otherwise check the internet connection and the clock (timedatectl). Then run the setup again."; }
  rm -f "$NS_SCRIPT"
  # If the NodeSource source could not be added (no internet, wrong server clock, apt busy), apt would quietly install Ubuntu's old Node 18.
  CANDIDATE="$(apt-cache policy nodejs | awk '/Candidate:/ {print $2}')"
  case "$CANDIDATE" in
    2[2-9].* | [3-9][0-9].*) ;;
    *) fail "could not add the Node.js 22 package source (deb.nodesource.com): apt offers only version ${CANDIDATE:-none}. Possible causes: apt was busy with the server's own updates (wait 10 minutes), no internet, or a wrong clock (run: timedatectl). Then run the setup again." ;;
  esac
  apt-get install -y -qq nodejs >/dev/null
fi
node_ok || fail "Node.js 22.16 or newer could not be installed at $NODE (found $("$NODE" -v 2>/dev/null || echo none)). Run the setup again; if it repeats, check the server's internet connection and clock (timedatectl)."
echo "Node $("$NODE" -v)"

say "3/9 Checking your go-live values"
"$NODE" --disable-warning=ExperimentalWarning "$SRC/scripts/launch-env.js" check "$VALUES" || fail "fix the values above in $VALUES and run the setup again."
SITE="$("$NODE" --disable-warning=ExperimentalWarning "$SRC/scripts/launch-env.js" get "$VALUES" SITE)"
ADMIN_EMAIL="$("$NODE" --disable-warning=ExperimentalWarning "$SRC/scripts/launch-env.js" get "$VALUES" ADMIN_EMAIL)"
ADMIN_NAME="$("$NODE" --disable-warning=ExperimentalWarning "$SRC/scripts/launch-env.js" get "$VALUES" ADMIN_NAME)"
ADMIN_MOBILE="$("$NODE" --disable-warning=ExperimentalWarning "$SRC/scripts/launch-env.js" get "$VALUES" ADMIN_MOBILE)"

say "4/9 Caddy (HTTPS)"
if ! command -v caddy >/dev/null; then
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https >/dev/null
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' >/etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt_update
  apt-get install -y -qq caddy >/dev/null
fi
caddy version

say "5/9 App files in $APP"
id thokly >/dev/null 2>&1 || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin thokly
mkdir -p "$APP" "$DATA" "$DATA/backups"
APP_REAL="$(cd "$APP" && pwd -P)"
if [ "$SRC" != "$APP_REAL" ]; then
  case "$SRC/" in "$APP_REAL/"* | "$APP.new/"* | "$APP-previous/"*) fail "the release is inside $APP, which the setup replaces. Unpack it in your home folder (~/thokly-release, as in GO-LIVE.md) and run the setup from there." ;; esac
fi
chown -R thokly:thokly "$DATA"
chmod 750 "$DATA"
if [ -f "$DATA/thokly.db" ] && [ -f "$APP/scripts/backup.js" ]; then
  echo "Backing up the existing database first:"
  (cd "$APP" && runuser -u thokly -- env THOKLY_DB="$DATA/thokly.db" "$NODE" --disable-warning=ExperimentalWarning scripts/backup.js) \
    || fail "the backup of the existing database failed (its message is above), so nothing was changed. If it says the disk is full, free some space (docs/LAUNCH.md §4), then run the setup again."
fi
if [ "$SRC" != "$APP_REAL" ]; then
  # Copy the new code next to the old one first, then swap: the running site is without its code only for a moment.
  rm -rf "$APP.new" && mkdir -p "$APP.new"
  tar -C "$SRC" --exclude=./data --exclude=./snapshots --exclude=./node_modules --exclude=./release --exclude=./.claude --exclude=./.git --exclude=./.github --exclude=./launch-values.env -cf - . | tar -C "$APP.new" -xf -
  [ -f "$APP.new/src/server.js" ] || fail "the release could not be copied to $APP.new."
  find "$APP" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} +
  shopt -s dotglob
  for e in "$APP.new"/*; do mv "$e" "$APP/"; done
  shopt -u dotglob
  rmdir "$APP.new"
fi
chown root:root "$APP"
find "$APP" -mindepth 1 -maxdepth 1 ! -name data -exec chown -R root:root {} +

say "6/9 Settings (/etc/thokly.env) and HTTPS config"
"$NODE" --disable-warning=ExperimentalWarning "$APP/scripts/launch-env.js" env "$VALUES" >/etc/thokly.env.new
chmod 600 /etc/thokly.env.new && chown root:root /etc/thokly.env.new && mv /etc/thokly.env.new /etc/thokly.env
"$NODE" --disable-warning=ExperimentalWarning "$APP/scripts/launch-env.js" caddy "$VALUES" >/etc/caddy/Caddyfile.new
caddy validate --config /etc/caddy/Caddyfile.new --adapter caddyfile >/dev/null 2>&1 || { caddy validate --config /etc/caddy/Caddyfile.new --adapter caddyfile; fail "the generated Caddyfile is not valid."; }
mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile

say "7/9 Service, nightly backup, firewall"
install -m 644 "$APP/deploy/backup.cron" /etc/cron.d/thokly
if [ "$TEST_MODE" = 1 ]; then
  pkill -f "$APP/src/server.js" 2>/dev/null || true
  # /etc/thokly.env is root-only (as systemd reads it): load it here and hand the values to the app user.
  ( set -a; . /etc/thokly.env; set +a; cd "$APP"; exec runuser -u thokly -- "$NODE" --disable-warning=ExperimentalWarning "$APP/src/server.js" ) >/var/log/thokly-test.log 2>&1 &
else
  install -m 644 "$APP/deploy/thokly.service" /etc/systemd/system/thokly.service
  systemctl daemon-reload
  systemctl enable cron >/dev/null 2>&1 || true
  systemctl restart cron >/dev/null 2>&1 || true # picks up the India time zone for the 02:30 backup
  systemctl enable thokly >/dev/null
  systemctl restart thokly
  systemctl enable caddy >/dev/null
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
  if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
    ufw allow 80/tcp >/dev/null && ufw allow 443/tcp >/dev/null && echo "Firewall: opened ports 80 and 443."
  else
    echo "Firewall: not active, left as it is (ports 80 and 443 must be open in your provider's firewall)."
  fi
fi

say "8/9 Waiting for Thokly to answer"
ok=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 http://127.0.0.1:3000/healthz >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
if [ "$ok" != 1 ]; then
  [ "$TEST_MODE" = 1 ] && tail -20 /var/log/thokly-test.log >&2 || journalctl -u thokly -n 30 --no-pager >&2 || true
  fail "Thokly did not start (see the log above)."
fi
echo "Thokly is running."

say "9/9 First ops login"
# The ops logins already in the database (read-only, as the app user). A failed read stops here: guessing "none" would
# reset an existing login's password.
ADMINS="$(cd "$DATA" && runuser -u thokly -- "$NODE" --disable-warning=ExperimentalWarning -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  for (const r of db.prepare("SELECT email FROM users WHERE role = ? ORDER BY id").all("admin")) console.log(r.email.toLowerCase());' "$DATA/thokly.db")" \
  || fail "could not read the ops logins from the database (the error is above). Run the setup again; if it repeats, see docs/LAUNCH.md §4."
LOGIN_EMAIL="$ADMIN_EMAIL"
if [ -z "$ADMINS" ]; then
  (cd "$APP" && runuser -u thokly -- env THOKLY_DB="$DATA/thokly.db" "$NODE" --disable-warning=ExperimentalWarning scripts/create-admin.js "$ADMIN_EMAIL" "$ADMIN_NAME" $ADMIN_MOBILE)
  echo "Keep this password safe: it is shown only once."
else
  case $'\n'"$ADMINS"$'\n' in
    *$'\n'"$ADMIN_EMAIL"$'\n'*)
      echo "The ops login $ADMIN_EMAIL already exists; its password is unchanged."
      echo "(Lost it? This prints a new one:  cd $APP && sudo -u thokly node scripts/create-admin.js $ADMIN_EMAIL)"
      ;;
    *)
      LOGIN_EMAIL="${ADMINS%%$'\n'*}"
      echo "An ops login already exists (${ADMINS//$'\n'/, }); it is unchanged, and $ADMIN_EMAIL was not created."
      echo "(To add $ADMIN_EMAIL as another ops login:  cd $APP && sudo -u thokly node scripts/create-admin.js $ADMIN_EMAIL)"
      ;;
  esac
fi

if [ "$TEST_MODE" != 1 ]; then
  if curl -fsS --max-time 15 "https://$SITE/healthz" >/dev/null 2>&1; then
    HTTPS="https://$SITE is live with HTTPS."
  else
    HTTPS="https://$SITE does not answer yet: check that the domain's DNS points to this server's IP (it can take up to an hour), then open the site. Caddy gets the certificate on its own."
  fi
else
  HTTPS="(test mode: HTTPS not checked)"
fi

cat <<EOF

────────────────────────────────────────────────────────────
 Thokly is set up.
   $HTTPS
   Log in at https://$SITE/login with $LOGIN_EMAIL.
 Next: the launch-day test in docs/LAUNCH.md §3 (small real payments).
 Change a setting later: edit $VALUES,
   then run:  sudo bash $APP/deploy/setup.sh $VALUES
 Logs: journalctl -u thokly -f      Backups: $DATA/backups (nightly, 02:30 IST)
 Restore a backup: sudo bash $APP/deploy/restore.sh
 Update later: see GO-LIVE.md ("Updates"); it runs  sudo bash deploy/update.sh
────────────────────────────────────────────────────────────
EOF
