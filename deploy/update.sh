#!/usr/bin/env bash
# Thokly: install a new release on a server set up with deploy/setup.sh. Run from the unpacked NEW release:
#   sudo bash deploy/update.sh
# Takes a backup first, keeps the previous version, and switches back automatically if the new one fails to start
# (or if any step after installing it fails).
set -euo pipefail

APP=/opt/thokly
DATA=$APP/data
PREV=/opt/thokly-previous
NEW=/opt/thokly.new
NODE="${THOKLY_NODE:-/usr/bin/node}"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
TEST_MODE="${THOKLY_SETUP_TEST:-0}"
STAGE=before # before: nothing changed yet | swapped: the new code is in place | rollback | done
BACKUP_FILE=""
VERSION_BEFORE=unknown

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[31mUpdate stopped: %s\033[0m\n' "$*" >&2; exit 1; }

restart() {
  if [ "$TEST_MODE" = 1 ]; then
    pkill -f "$APP/src/server.js" 2>/dev/null || true
    sleep 1
    ( set -a; . /etc/thokly.env; set +a; cd "$APP"; exec runuser -u thokly -- "$NODE" --disable-warning=ExperimentalWarning "$APP/src/server.js" ) >>/var/log/thokly-test.log 2>&1 &
  else
    systemctl restart thokly
  fi
}
healthy() {
  for _ in $(seq 1 30); do
    curl -fsS --max-time 2 http://127.0.0.1:3000/healthz >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
show_log() {
  if [ "$TEST_MODE" = 1 ]; then tail -20 /var/log/thokly-test.log >&2 || true; else journalctl -u thokly -n 30 --no-pager >&2 || true; fi
}

# The database's data version (PRAGMA user_version) plus a fingerprint of its tables and indexes, so any change a new
# version makes (also a plain ALTER TABLE) shows. Read as the app user, read-only, so no root-owned files appear in data/.
data_version() {
  (cd "$DATA" && runuser -u thokly -- "$NODE" --disable-warning=ExperimentalWarning -e '
    const { DatabaseSync } = require("node:sqlite");
    const { createHash } = require("node:crypto");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE ? ORDER BY type, name").all("sqlite_%").map((r) => r.sql).join("\n");
    process.stdout.write(db.prepare("PRAGMA user_version").get().user_version + "/" + createHash("sha256").update(sql).digest("hex").slice(0, 12));' "$DATA/thokly.db" 2>/dev/null) || echo unknown
}

# Put the previous version back: its code, its systemd unit and its cron file; then start it.
rollback() {
  find "$APP" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} +
  tar -C "$PREV" -cf - . | tar -C "$APP" -xf -
  if [ "$TEST_MODE" != 1 ] && [ -f "$APP/deploy/thokly.service" ]; then
    install -m 644 "$APP/deploy/thokly.service" /etc/systemd/system/thokly.service
    systemctl daemon-reload
  fi
  if [ -f "$APP/deploy/backup.cron" ]; then install -m 644 "$APP/deploy/backup.cron" /etc/cron.d/thokly; fi
  restart
}

# After a rollback: say whether the previous version runs, and how to put back the backup taken before this update.
report_rollback() {
  local why="$1" restore="$APP/deploy/restore.sh" after
  if [ ! -f "$restore" ]; then restore="$SRC/deploy/restore.sh"; fi
  if healthy; then
    after="$(data_version)"
    if [ "$after" != "$VERSION_BEFORE" ]; then
      echo "Note: before failing, the new version had already changed the database (data version $VERSION_BEFORE -> $after)." >&2
      echo "The previous version runs on it. If anything looks wrong, put back the backup taken just before this update:" >&2
      echo "  sudo bash $restore ${BACKUP_FILE##*/}" >&2
    fi
    fail "$why, so the previous version is running again. The log above says why."
  fi
  show_log
  fail "neither version started (the log above says why). Put back the backup taken just before this update:  sudo bash $restore ${BACKUP_FILE##*/}  (docs/LAUNCH.md §4)."
}

on_err() {
  local status=$?
  trap - ERR
  set +e
  case "$STAGE" in
    swapped)
      printf '\n\033[31mA step after installing the new version failed (see its message). Switching back to the previous version...\033[0m\n' >&2
      STAGE=rollback
      rollback
      report_rollback "a step of the update failed"
      ;;
    *)
      printf '\n\033[31mUpdate stopped: the step above failed (see its message). Thokly was not changed: the previous version is still running.\033[0m\n' >&2
      ;;
  esac
  exit "$status"
}
trap on_err ERR

[ "$(id -u)" -eq 0 ] || fail "run it with sudo:  sudo bash deploy/update.sh"
[ -f /etc/thokly.env ] && [ -d "$DATA" ] || fail "this server is not set up yet: run deploy/setup.sh first."
[ -f "$SRC/src/server.js" ] || fail "run this from the unpacked new release."
for d in "$APP" "$PREV" "$NEW"; do
  case "$SRC/" in "$(cd "$d" 2>/dev/null && pwd -P || echo "$d")/"*) fail "the new release is inside $d, which the update replaces. Unpack it in your home folder (~/thokly-release, as in GO-LIVE.md) and run it from there." ;; esac
done

say "1/4 Backup of the database"
BACKUP_OUT="$(cd "$APP" && runuser -u thokly -- env THOKLY_DB="$DATA/thokly.db" "$NODE" --disable-warning=ExperimentalWarning scripts/backup.js)"
echo "$BACKUP_OUT"
BACKUP_FILE="$(printf '%s\n' "$BACKUP_OUT" | sed -n 's/^Backup written: \(.*\.db\) (.*/\1/p')"
VERSION_BEFORE="$(data_version)"

say "2/4 Preparing the new version (the current one keeps running)"
rm -rf "$NEW" && mkdir -p "$NEW"
tar -C "$SRC" --exclude=./data --exclude=./snapshots --exclude=./node_modules --exclude=./release --exclude=./.claude --exclude=./.git --exclude=./.github --exclude=./launch-values.env -cf - . | tar -C "$NEW" -xf -
chown -R root:root "$NEW"
[ -f "$NEW/src/server.js" ] || fail "the new release could not be copied to $NEW."
rm -rf "$PREV" && mkdir -p "$PREV"
tar -C "$APP" --exclude=./data -cf - . | tar -C "$PREV" -xf -

say "3/4 Installing the new version"
STAGE=swapped
find "$APP" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} +
shopt -s dotglob
for e in "$NEW"/*; do mv "$e" "$APP/"; done
shopt -u dotglob
rmdir "$NEW"
chown root:root "$APP"
chown -R thokly:thokly "$DATA"
if [ "$TEST_MODE" != 1 ]; then
  install -m 644 "$APP/deploy/thokly.service" /etc/systemd/system/thokly.service
  systemctl daemon-reload
fi
install -m 644 "$APP/deploy/backup.cron" /etc/cron.d/thokly

say "4/4 Restarting"
restart
if healthy; then
  STAGE=done
  echo "Updated: Thokly is running the new version. (Previous version kept in $PREV.)"
  exit 0
fi
echo "The new version did not start. Switching back to the previous one..." >&2
show_log
trap - ERR
set +e # from here every step is tried; report_rollback says what runs at the end
STAGE=rollback
rollback
report_rollback "the new version failed to start"
