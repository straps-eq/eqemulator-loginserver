#!/bin/bash
# ──────────────────────────────────────────────
# Hourly off-site backup of the loginserver stack.
#
# Builds one self-contained, AES-256 encrypted 7-Zip archive (database dump,
# .env, login.json, nginx config, uploads, TLS certificate, updater policy,
# crontab, restore kit), tests it, uploads it to
# Dropbox with rclone and prunes old copies. Open an archive with 7-Zip and
# the backup passphrase; RESTORE.md inside explains the rest.
#
# One-time setup (as the user that runs this, normally straps):
#   1. Passphrase, also kept in the operators' password manager:
#        mkdir -p ~/.config/eqemu-backup
#        read -rsp "Passphrase: " p && printf %s "$p" > ~/.config/eqemu-backup/passphrase
#        chmod 600 ~/.config/eqemu-backup/passphrase
#   2. A Dropbox rclone remote named "dropbox" in ~/.config/rclone/rclone.conf
#   3. docker build -t eqemu-backup-tools:1 /opt/eqemu/scripts/backup
#   4. cron: 30 * * * * /opt/eqemu/scripts/backup-offsite.sh >> /opt/eqemu/logs/backup.log 2>&1
#
# Dropbox layout: hourly/ every run (kept 2 days), daily/ from the 03:30 UTC
# run (kept 14 days), weekly/ from Sunday's 03:30 UTC run (kept 8 weeks).
# Prometheus history goes in its own archive (prometheus-backup-*.7z) from the
# 03 UTC run only, into daily/ (kept 3 days) and weekly/ (kept 4 weeks); PROMETHEUS=1
# forces it on any run, PROMETHEUS=0 skips it.
#
# Env overrides: BACKUP_REMOTE (default dropbox:apps/loginserver), UPLOAD=0 to
# build and test the archive without uploading, HEALTHCHECK_URL (or a URL in
# ~/.config/eqemu-backup/healthcheck_url) to ping healthchecks.io-style /start,
# success and /fail.
# ──────────────────────────────────────────────
set -euo pipefail
umask 077

EQEMU_DIR="${EQEMU_DIR:-/opt/eqemu}"
KIT_DIR="$(cd "$(dirname "$0")" && pwd)/backup"
PASSFILE="${BACKUP_PASSFILE:-$HOME/.config/eqemu-backup/passphrase}"
RCLONE_CONF_DIR="${RCLONE_CONF_DIR:-$HOME/.config/rclone}"
REMOTE="${BACKUP_REMOTE:-dropbox:apps/loginserver}"
LOCAL_DIR="${BACKUP_LOCAL_DIR:-$HOME/eqemu-backups}"
TOOLS_IMAGE="${BACKUP_TOOLS_IMAGE:-eqemu-backup-tools:1}"
UPLOAD="${UPLOAD:-1}"
KEEP_HOURLY_HOURS=48
KEEP_DAILY_DAYS=14
KEEP_WEEKLY_DAYS=56
KEEP_LOCAL=3
KEEP_LOCAL_PROMETHEUS=2
# Prometheus archives are large, so keep fewer of them off-site.
KEEP_PROM_DAILY_DAYS=3
KEEP_PROM_WEEKLY_DAYS=28

HEALTHCHECK_FILE="${HEALTHCHECK_FILE:-$HOME/.config/eqemu-backup/healthcheck_url}"
if [ -z "${HEALTHCHECK_URL:-}" ] && [ -s "$HEALTHCHECK_FILE" ]; then
  HEALTHCHECK_URL="$(tr -d '[:space:]' < "$HEALTHCHECK_FILE")"
fi

log() { echo "[$(date -u '+%Y-%m-%d %H:%M:%S')] $*"; }
ping_hc() {
  [ -n "${HEALTHCHECK_URL:-}" ] || return 0
  curl -fsS -m 10 --retry 3 "$HEALTHCHECK_URL$1" >/dev/null 2>&1 || log "warning: healthcheck ping failed"
}
fail() { log "BACKUP FAILED: $*"; exit 1; }
# Any non-zero exit (fail() or a failed command under set -e) reports to the
# healthcheck, which then alerts; a missed night alerts via its schedule.
trap 'rc=$?; [ $rc -ne 0 ] && ping_hc /fail; exit $rc' EXIT

[ -s "$PASSFILE" ] || fail "passphrase file $PASSFILE missing or empty"
[ "$(stat -c %a "$PASSFILE")" = "600" ] || fail "$PASSFILE must be chmod 600"
# Image cleanup on the host can remove the tools image; rebuild it rather than
# skipping the backup.
if ! docker image inspect "$TOOLS_IMAGE" >/dev/null 2>&1; then
  log "tools image $TOOLS_IMAGE missing, building it"
  docker build -q -t "$TOOLS_IMAGE" "$KIT_DIR" >/dev/null 2>&1 \
    || fail "tools image $TOOLS_IMAGE missing and build failed (docker build -t $TOOLS_IMAGE $KIT_DIR)"
fi

DATE="$(date -u +%Y-%m-%d)"
HOUR="$(date -u +%H)"
NAME="loginserver-backup-${DATE}_${HOUR}00"
WORK="$(mktemp -d)"
trap 'rc=$?; rm -rf "$WORK"; [ $rc -ne 0 ] && ping_hc /fail; exit $rc' EXIT
STAGE="$WORK/$NAME"
mkdir -p "$STAGE" "$WORK/out" "$LOCAL_DIR"

log "=== Backup $NAME started ==="
ping_hc /start

# 1. Database: one consistent InnoDB snapshot, root password read inside the container.
docker exec eqemu-mariadb sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb-dump -uroot \
  --single-transaction --quick --routines --events --triggers --databases "$MARIADB_DATABASE"' \
  | gzip > "$STAGE/eqemu_login.sql.gz"
# grep -q stops reading early, so feed it from a process substitution: under
# pipefail, gunzip's SIGPIPE would otherwise fail the check.
grep -q 'CREATE TABLE `login_accounts`' <(gunzip -c "$STAGE/eqemu_login.sql.gz") || fail "dump has no login_accounts table"
gunzip -c "$STAGE/eqemu_login.sql.gz" | tail -n 1 | grep -q 'Dump completed' || fail "dump did not complete"

# 2. Configuration needed to stand the service up again.
cp -p "$EQEMU_DIR/.env" "$STAGE/env"
cp -p "$EQEMU_DIR/loginserver/login.json" "$STAGE/login.json"
cp -p "$EQEMU_DIR/nginx/conf.d/default.conf" "$STAGE/nginx-default.conf"
cp -p "$KIT_DIR/RESTORE.md" "$KIT_DIR/restore.sh" "$STAGE/"

# 2b. Files that live outside the database: uploaded server banners, the TLS
# certificate (a Cloudflare Origin certificate cannot be re-issued by certbot),
# this node's update policy and pinned versions, and the cron schedule.
FILES=()
for p in uploads certbot/conf updater.conf versions.env; do
  [ -e "$EQEMU_DIR/$p" ] && FILES+=("$p")
done
# GNU tar exits 1 when a file changes while it is read; that is not a failure here.
if [ "${#FILES[@]}" -gt 0 ]; then
  tar -C "$EQEMU_DIR" -czf "$STAGE/files.tar.gz" "${FILES[@]}" || [ $? -eq 1 ] || fail "could not archive ${FILES[*]}"
fi
crontab -l > "$STAGE/crontab" 2>/dev/null || true

# 2c. The loginserver data volume: the opcode files it loads at start (live,
# ToB, EQL and older clients) and its schema files. Owned by root, so read it
# through a container rather than from the host.
docker run --rm --network none --volumes-from eqemu-loginserver:ro "$TOOLS_IMAGE" \
  tar -C /opt/loginserver/data -cf - . | gzip > "$STAGE/loginserver-data.tar.gz" \
  || fail "could not archive the loginserver data volume"
grep -q login_opcodes <(tar -tzf "$STAGE/loginserver-data.tar.gz") \
  || fail "loginserver data archive has no opcode files"
{
  echo "backup_date_utc=$DATE"
  echo "host=$(hostname)"
  echo "release=$(git -C "$EQEMU_DIR" describe --tags --always 2>/dev/null || echo unknown)"
  for s in loginserver web upgrade-agent; do
    echo "image_$s=$(docker inspect -f '{{.Config.Image}}@{{.Image}}' "eqemu-$s" 2>/dev/null || echo unknown)"
  done
} > "$STAGE/VERSION"

# 3. Encrypt (AES-256, file names hidden) and test the archive before it leaves the host.
# encrypt <folder under $WORK> <7z level>: writes $WORK/out/<folder>.7z
encrypt() {
  docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$WORK:/work" -v "$PASSFILE:/run/passphrase:ro" "$TOOLS_IMAGE" sh -c '
    set -e
    p="$(cat /run/passphrase)"
    cd /work
    7z a -t7z -mx='"$2"' -mhe=on -p"$p" "out/'"$1"'.7z" "'"$1"'" >/dev/null
    7z t -p"$p" "out/'"$1"'.7z" >/dev/null
  ' || return 1
  chmod 600 "$WORK/out/$1.7z"
}
encrypt "$NAME" 5
ARCHIVE="$WORK/out/$NAME.7z"
log "Archive built and tested: $(du -h "$ARCHIVE" | cut -f1)"

# 4. Keep the last few archives on the host for a fast restore.
cp -p "$ARCHIVE" "$LOCAL_DIR/"
ls -1t "$LOCAL_DIR"/loginserver-backup-*.7z | tail -n +$((KEEP_LOCAL + 1)) | xargs -r rm -f

rc() {
  docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$RCLONE_CONF_DIR:/config" -v "$WORK/out:/out:ro" \
    "$TOOLS_IMAGE" rclone --config /config/rclone.conf "$@"
}

# 5. Upload: hourly copy every run, daily copy from the 03 UTC run, weekly on Sundays, then prune.
if [ "$UPLOAD" = "1" ]; then
  [ -s "$RCLONE_CONF_DIR/rclone.conf" ] || fail "no rclone config in $RCLONE_CONF_DIR"
  # Pruning a folder that does not exist yet fails, so make sure all three are there.
  rc mkdir "$REMOTE/hourly"
  rc mkdir "$REMOTE/daily"
  rc mkdir "$REMOTE/weekly"
  rc copy "/out/$NAME.7z" "$REMOTE/hourly/"
  if [ "$HOUR" = "03" ]; then
    rc copy "/out/$NAME.7z" "$REMOTE/daily/"
    if [ "$(date -u +%u)" = "7" ]; then
      rc copy "/out/$NAME.7z" "$REMOTE/weekly/"
    fi
  fi
  rc delete "$REMOTE/hourly/" --min-age "${KEEP_HOURLY_HOURS}h" --include 'loginserver-backup-*.7z'
  rc delete "$REMOTE/daily/" --min-age "${KEEP_DAILY_DAYS}d" --include 'loginserver-backup-*.7z'
  rc delete "$REMOTE/weekly/" --min-age "${KEEP_WEEKLY_DAYS}d" --include 'loginserver-backup-*.7z'
  log "Uploaded to $REMOTE/hourly/$NAME.7z"
else
  log "UPLOAD=0: archive kept locally only ($LOCAL_DIR/$NAME.7z)"
fi

# 6. Prometheus history (required): once a day, in its own archive because it
# is hundreds of MB. Runs after the main archive is safely uploaded, so a
# problem here never holds the database backup back; it still fails the run.
# TSDB blocks are immutable; the head/WAL is copied as it stands and
# Prometheus replays it on start.
backup_prometheus() {
  local pname="prometheus-backup-${DATE}_${HOUR}00"
  docker inspect eqemu-prometheus >/dev/null 2>&1 || { log "eqemu-prometheus container not found"; return 1; }
  mkdir -p "$WORK/$pname" || return 1
  docker run --rm --network none --volumes-from eqemu-prometheus:ro "$TOOLS_IMAGE" \
    tar -C /prometheus -cf - . > "$WORK/$pname/prometheus-data.tar" \
    || { log "could not archive Prometheus data"; return 1; }
  grep -q "wal/" <(tar -tf "$WORK/$pname/prometheus-data.tar") || { log "Prometheus archive has no wal/ directory"; return 1; }
  # TSDB chunks are already compressed: store fast rather than squeeze.
  encrypt "$pname" 1 || { log "could not encrypt the Prometheus archive"; return 1; }
  rm -rf "${WORK:?}/$pname"
  log "Prometheus archive built and tested: $(du -h "$WORK/out/$pname.7z" | cut -f1)"
  cp -p "$WORK/out/$pname.7z" "$LOCAL_DIR/" || return 1
  ls -1t "$LOCAL_DIR"/prometheus-backup-*.7z | tail -n +$((KEEP_LOCAL_PROMETHEUS + 1)) | xargs -r rm -f
  if [ "$UPLOAD" = "1" ]; then
    rc copy "/out/$pname.7z" "$REMOTE/daily/" || return 1
    if [ "$(date -u +%u)" = "7" ]; then
      rc copy "/out/$pname.7z" "$REMOTE/weekly/" || return 1
    fi
    rc delete "$REMOTE/daily/" --min-age "${KEEP_PROM_DAILY_DAYS}d" --include 'prometheus-backup-*.7z' || return 1
    rc delete "$REMOTE/weekly/" --min-age "${KEEP_PROM_WEEKLY_DAYS}d" --include 'prometheus-backup-*.7z' || return 1
    log "Uploaded to $REMOTE/daily/$pname.7z"
  fi
}
if [ "${PROMETHEUS:-auto}" = "1" ] || { [ "${PROMETHEUS:-auto}" = "auto" ] && [ "$HOUR" = "03" ]; }; then
  backup_prometheus || fail "main archive is done, but the Prometheus history backup failed"
fi

ping_hc ""

log "=== Backup $NAME complete ==="
