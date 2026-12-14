#!/usr/bin/env bash
# CI only: rehearse GO-LIVE.md on a fresh Ubuntu 22.04 or 24.04 container (no systemd, so THOKLY_SETUP_TEST=1):
# first setup, a repeat setup, a good update, a backup as the app user, and a restore.
set -euo pipefail
export THOKLY_SETUP_TEST=1 DEBIAN_FRONTEND=noninteractive
step() { printf '\n\033[1m### %s\033[0m\n' "$*"; }
health() { curl -fsS --max-time 5 http://127.0.0.1:3000/healthz; echo; }
# Fetch a page in full, then look for the text. Not `curl | grep -q`: grep -q quits at the first match, and if curl
# still has bytes to write it fails with exit 23 (write error), which pipefail turns into a failed rehearsal.
page_has() {
  local body
  body="$(curl -fsS --max-time 10 "http://127.0.0.1:3000$1")" || { echo "GET $1 failed"; return 1; }
  grep -qF -- "$2" <<<"$body" || { echo "GET $1 does not contain: $2"; return 1; }
}

apt-get update -qq && apt-get install -y -qq ca-certificates curl tar >/dev/null
cp /ci/values.env ~/launch-values.env
rm -rf ~/thokly-release && mkdir ~/thokly-release && tar -xzf /rel/thokly-*.tar.gz -C ~/thokly-release
[ ! -e ~/thokly-release/.git ] && [ ! -e ~/thokly-release/data ] || { echo "release contains .git or data"; exit 1; }
cd ~/thokly-release

step "first setup"
bash deploy/setup.sh ~/launch-values.env | tee /tmp/setup1.log
grep -q 'Keep this password safe' /tmp/setup1.log
health
page_has / 'Thokly'
page_has /legal/terms 'Thokly Commerce Private Limited'
[ "$(stat -c %U /opt/thokly/data/thokly.db)" = thokly ]
[ "$(stat -c %a /etc/thokly.env)" = 600 ]
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null

step "repeat setup keeps the ops login"
bash deploy/setup.sh ~/launch-values.env | tee /tmp/setup2.log
grep -q 'already exists; its password is unchanged' /tmp/setup2.log
health

step "good update"
bash deploy/update.sh | tee /tmp/update.log
health
[ -d /opt/thokly-previous/src ]

step "backup as the app user, then restore it"
(cd /opt/thokly && runuser -u thokly -- env THOKLY_DB=/opt/thokly/data/thokly.db node --disable-warning=ExperimentalWarning scripts/backup.js)
B="$(ls -t /opt/thokly/data/backups/ | grep -v partial | sed -n 1p)" # sed reads all input (head -1 could SIGPIPE grep)
[ -n "$B" ]
bash /opt/thokly/deploy/restore.sh "$B" </dev/null | tee /tmp/restore.log
health

step "a blank UPI ID is refused before anything changes"
sed 's/^PAY_UPI_ID=.*/PAY_UPI_ID=/' ~/launch-values.env >/tmp/bad.env
if bash deploy/setup.sh /tmp/bad.env >/tmp/bad.log 2>&1; then echo "setup accepted a blank UPI ID"; exit 1; fi
grep -q 'PAY_UPI_ID' /tmp/bad.log
health

echo; echo "Deploy rehearsal passed."
