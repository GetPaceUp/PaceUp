#!/usr/bin/env bash
# Keeps the VM's small disk from filling up (it did on 18 Dec 2026 and stopped WhatsApp from saving its login).
# auto-deploy.sh runs this every minute as root; it only acts once an hour:
#   - journal capped at 200 MB; rotated logs deleted; syslog or any .log over 200-300 MB emptied
#   - on-server DB backups: newest 5 pre-deploy, newest 7 nightly
#   - old Caddyfile / env backups: newest 3 each
#   - package caches emptied
#   - WhatsApp the Super Admin once a day if less than 2 GB is free
# It never touches the database, WhatsApp logins, or photos.
set -uo pipefail
STATE_DIR="${STATE_DIR:-/var/lib/paceup}"
APP="${APP:-/opt/paceup}"
RUN_AS="${RUN_AS-runuser -u amit --}"
MIN_FREE_MB="${MIN_FREE_MB:-2048}"
stamp_file="$STATE_DIR/disk-care-last"
[ -z "${FORCE:-}" ] && [ -f "$stamp_file" ] && [ -n "$(find "$stamp_file" -mmin -60 2>/dev/null)" ] && exit 0
touch "$stamp_file" 2>/dev/null || true
keep_newest() { # $1 = dir, $2 = name glob, $3 = how many to keep
  [ -d "$1" ] || return 0
  find "$1" -maxdepth 1 -type f -name "$2" -printf '%T@ %p\n' | sort -rn | tail -n +"$(( $3 + 1 ))" | cut -d' ' -f2- | while read -r f; do rm -f -- "$f"; done
}
journalctl --vacuum-size=200M >/dev/null 2>&1 || true
# Plain log files (this is what actually filled the disk: syslog grew to 1.7 GB). Rotated copies go; a big live file is emptied.
LOG_DIR="${LOG_DIR:-/var/log}"
find "$LOG_DIR" -maxdepth 1 -type f \( -name '*.[0-9]' -o -name '*.gz' \) -delete 2>/dev/null || true
find "$LOG_DIR" -maxdepth 3 -type f -name '*.log' -size +200M -exec truncate -s 0 {} \; 2>/dev/null || true
for f in syslog kern.log auth.log; do [ -f "$LOG_DIR/$f" ] && [ "$(stat -c %s "$LOG_DIR/$f")" -gt 314572800 ] && truncate -s 0 "$LOG_DIR/$f"; done
keep_newest "$STATE_DIR/backups" 'paceup-pre-auto-*' 5
keep_newest "$STATE_DIR/backups/nightly" '*' 7
keep_newest /etc/caddy 'Caddyfile.bak-*' 3
keep_newest /etc 'paceup.env.bak-*' 3
apt-get clean >/dev/null 2>&1 || true
[ -d "${NPM_CACHE:-/home/amit/.npm}" ] && rm -rf "${NPM_CACHE:-/home/amit/.npm}/_cacache" 2>/dev/null || true
free_mb=$(df -Pm "$STATE_DIR" | awk 'NR==2{print $4}')
if [ "${free_mb:-0}" -lt "$MIN_FREE_MB" ]; then
  alert="$STATE_DIR/disk-care-alerted"
  if [ -z "$(find "$alert" -mmin -1440 2>/dev/null)" ]; then
    touch "$alert"
    (cd "$APP" && { [ -n "$RUN_AS" ] && $RUN_AS node deploy/notify.cjs "⚠️ PaceUp: the server disk is nearly full (${free_mb} MB free). Backups and logs are already trimmed, so something else is growing." || node deploy/notify.cjs "⚠️ PaceUp: the server disk is nearly full (${free_mb} MB free)."; }) || true
  fi
fi
exit 0
