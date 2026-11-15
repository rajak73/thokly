#!/usr/bin/env bash
# Thokly: put a backup of the database back in place. On the server:
#   sudo bash /opt/thokly/deploy/restore.sh                             lists the backups, restores the newest one that checks out
#   sudo bash /opt/thokly/deploy/restore.sh thokly-20261114-023000.db   restores that one (a name from the list, or a full path)
# It checks the backup first, keeps the current database in /opt/thokly/data/broken-<date>/, and starts Thokly again.
set -euo pipefail
export LC_ALL=C

APP=/opt/thokly
DATA=$APP/data
BK=$DATA/backups
NODE="${THOKLY_NODE:-/usr/bin/node}"
TEST_MODE="${THOKLY_SETUP_TEST:-0}" # 1 = inside a test container without systemd
STAGE=check                         # check: nothing changed yet | stopped: Thokly was stopped | started
BROKEN=""

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[31mRestore stopped: %s\033[0m\n' "$*" >&2; exit 1; }

svc_stop() {
  if [ "$TEST_MODE" = 1 ]; then
    pkill -f "$APP/src/server.js" 2>/dev/null || true
    for _ in $(seq 1 10); do pgrep -f "$APP/src/server.js" >/dev/null || return 0; sleep 1; done
    return 1
  fi
  systemctl stop thokly
}
svc_start() {
  if [ "$TEST_MODE" = 1 ]; then
    ( set -a; . /etc/thokly.env; set +a; cd "$APP"; exec runuser -u thokly -- "$NODE" --disable-warning=ExperimentalWarning "$APP/src/server.js" ) >>/var/log/thokly-test.log 2>&1 &
  else
    systemctl start thokly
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

# Prints "<n> orders, <n> logins" for a sound Thokly database, or the problem (exit 1). Read-only: nothing is written.
CHECK_JS='
  try {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const ok = Object.values(db.prepare("PRAGMA quick_check").get())[0];
    if (ok !== "ok") throw new Error("quick_check says: " + ok);
    const n = (t) => db.prepare("SELECT COUNT(*) AS n FROM " + t).get().n;
    process.stdout.write(n("orders") + " orders, " + n("users") + " logins");
  } catch (e) { process.stdout.write(e.message); process.exit(1); }'
check_db() { "$NODE" --disable-warning=ExperimentalWarning -e "$CHECK_JS" "$1"; }
when() { # thokly-20261114-023000.db -> 2026-11-14 02:30 IST
  local b="${1##*/}"
  if [[ "$b" =~ ^thokly-([0-9]{4})([0-9]{2})([0-9]{2})-([0-9]{2})([0-9]{2}) ]]; then
    printf '%s-%s-%s %s:%s IST' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}" "${BASH_REMATCH[5]}"
  else
    printf 'an unknown time'
  fi
}
mb() { echo "$((($(wc -c <"$1") + 1048575) / 1048576)) MB"; }

on_err() {
  local status=$?
  trap - ERR
  set +e
  if [ "$STAGE" = check ]; then
    printf '\n\033[31mRestore stopped: the step above failed (see its message). Nothing was changed.\033[0m\n' >&2
    exit "$status"
  fi
  printf '\n\033[31mRestore stopped: the step above failed (see its message). Putting the current database back...\033[0m\n' >&2
  rm -f "$DATA/thokly.db.restoring"
  if [ -n "$BROKEN" ] && [ -e "$BROKEN/thokly.db" ] && [ ! -e "$DATA/thokly.db" ]; then
    for f in thokly.db thokly.db-wal thokly.db-shm; do if [ -e "$BROKEN/$f" ]; then mv "$BROKEN/$f" "$DATA/"; fi; done
    rmdir "$BROKEN" 2>/dev/null
  fi
  svc_start
  if healthy; then
    echo "Thokly runs again on its current database; nothing was restored." >&2
  else
    show_log
    echo "Thokly did not start (the log above says why). See docs/LAUNCH.md §4." >&2
  fi
  exit "$status"
}
trap on_err ERR

[ "$(id -u)" -eq 0 ] || fail "run it with sudo:  sudo bash $APP/deploy/restore.sh"
[ -d "$BK" ] || fail "$BK does not exist: this server was not set up with deploy/setup.sh."

say "1/4 Choosing the backup"
if [ $# -ge 1 ]; then
  FILE="$1"
  case "$FILE" in */*) ;; *) FILE="$BK/$FILE" ;; esac
  case "$FILE" in "$DATA/thokly.db"*) fail "that is the live database itself. Give a file from the list (run this without a name to see it)." ;; esac
  [ -f "$FILE" ] || fail "there is no file $FILE. To see the backups, run this without a name:  sudo bash $APP/deploy/restore.sh"
  INFO="$(check_db "$FILE")" || fail "${FILE##*/} is not a usable backup ($INFO). Nothing was changed. Choose another one (run this without a name to see the list)."
else
  # Oldest first by the time in the name, as scripts/backup.js counts them: yyyymmdd-hhmm[ss], and a "-2" after its twin
  # (plain name order would put thokly-...-093000-2.db before thokly-...-093000.db).
  FOUND=()
  KEYED=""
  shopt -s nullglob
  for f in "$BK"/thokly-*.db; do
    [[ "${f##*/}" =~ ^thokly-([0-9]{8})-([0-9]{4,6})(-([0-9]+))?\.db$ ]] || continue
    [ -e "$f-journal" ] && continue # left by a backup that was interrupted
    t="${BASH_REMATCH[2]}000000"
    n="0000${BASH_REMATCH[4]:-1}"
    KEYED="$KEYED${BASH_REMATCH[1]}-${t:0:6}-${n:${#n}-4} $f"$'\n'
  done
  shopt -u nullglob
  while IFS= read -r f; do
    if [ -n "$f" ]; then FOUND+=("${f#* }"); fi
  done <<<"$(printf '%s' "$KEYED" | sort)"
  [ "${#FOUND[@]}" -gt 0 ] || fail "there are no backups in $BK."
  echo "Newest backups:"
  for ((i = ${#FOUND[@]} - 1; i >= 0 && i >= ${#FOUND[@]} - 5; i--)); do
    printf '  %s   %7s   %s\n' "$(when "${FOUND[$i]}")" "$(mb "${FOUND[$i]}")" "${FOUND[$i]##*/}"
  done
  FILE=""
  for ((i = ${#FOUND[@]} - 1; i >= 0; i--)); do
    if INFO="$(check_db "${FOUND[$i]}")"; then FILE="${FOUND[$i]}" && break; fi
    echo "  Skipping ${FOUND[$i]##*/}: not a usable backup ($INFO)."
  done
  [ -n "$FILE" ] || fail "none of the backups in $BK checks out. Nothing was changed."
fi
echo "Using ${FILE##*/} from $(when "$FILE"): $INFO, checked OK."
if [ -t 0 ]; then
  printf '\nThis replaces the live database with that backup: orders, payments and sign-ups made after %s will be missing.\nType yes to go ahead: ' "$(when "$FILE")"
  read -r answer
  [ "$answer" = yes ] || fail "not confirmed. Nothing was changed."
fi

say "2/4 Free disk space"
NEED_KB=$(($(wc -c <"$FILE") / 1024 + 65536)) # the copy, plus room for the files Thokly creates when it starts
FREE_KB="$(df -Pk "$DATA" | awk 'NR == 2 { print $4 }')"
[ "$FREE_KB" -ge "$NEED_KB" ] || fail "not enough free disk space: the restore needs about $((NEED_KB / 1024)) MB and only $((FREE_KB / 1024)) MB is free. Nothing was changed. Free some space first (docs/LAUNCH.md §4, \"Disk full\"), then run this again."
echo "$((FREE_KB / 1024)) MB free; the restore needs about $((NEED_KB / 1024)) MB."

say "3/4 Stopping Thokly and putting the backup in place"
STAGE=stopped
svc_stop
STAMP="$(date +%Y%m%d-%H%M%S)"
BROKEN="$DATA/broken-$STAMP"
n=2
while [ -e "$BROKEN" ]; do BROKEN="$DATA/broken-$STAMP-$n" && n=$((n + 1)); done
runuser -u thokly -- mkdir "$BROKEN"
for f in thokly.db thokly.db-wal thokly.db-shm; do
  if [ -e "$DATA/$f" ]; then mv "$DATA/$f" "$BROKEN/"; fi
done
cp "$FILE" "$DATA/thokly.db.restoring"
chown thokly:thokly "$DATA/thokly.db.restoring"
chmod 640 "$DATA/thokly.db.restoring"
INFO="$(cd "$DATA" && runuser -u thokly -- "$NODE" --disable-warning=ExperimentalWarning -e "$CHECK_JS" "$DATA/thokly.db.restoring")" || { echo "The copy does not check out: $INFO" >&2; false; }
mv "$DATA/thokly.db.restoring" "$DATA/thokly.db"
echo "The database it replaces is kept in $BROKEN."

say "4/4 Starting Thokly"
STAGE=started
svc_start
if ! healthy; then
  show_log
  fail "Thokly did not start with the restored database (the log above says why). The database it replaced is untouched in $BROKEN."
fi
trap - ERR
cat <<EOF

────────────────────────────────────────────────────────────
 Restored: Thokly runs on the backup ${FILE##*/}
   ($(when "$FILE"); $INFO).
 The database it replaced is kept in $BROKEN
   (delete that folder once everything looks right).
 Orders, payments and sign-ups made after $(when "$FILE") are not in it:
 check the bank statement and WhatsApp for anything to enter again.
────────────────────────────────────────────────────────────
EOF
