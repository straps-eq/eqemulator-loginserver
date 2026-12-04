#!/bin/bash
# Rebuild the loginserver stack from an extracted backup folder.
#   bash restore.sh /opt/eqemu            # fresh host
#   bash restore.sh /opt/eqemu --force    # replace a database that already has accounts
set -euo pipefail

TARGET="${1:?usage: restore.sh <install dir> [--force]}"
FORCE="${2:-}"
SRC="$(cd "$(dirname "$0")" && pwd)"
REPO="https://github.com/straps-eq/eqemulator-loginserver.git"

for f in eqemu_login.sql.gz env login.json nginx-default.conf VERSION; do
  [ -f "$SRC/$f" ] || { echo "missing $f next to restore.sh"; exit 1; }
done
RELEASE="$(sed -n 's/^release=//p' "$SRC/VERSION")"

if [ ! -d "$TARGET/.git" ]; then
  echo "Cloning $REPO at ${RELEASE:-main} into $TARGET"
  git clone -q "$REPO" "$TARGET"
  if [ -n "$RELEASE" ] && git -C "$TARGET" rev-parse -q --verify "$RELEASE^{commit}" >/dev/null; then
    git -C "$TARGET" checkout -q "$RELEASE"
  fi
fi

cd "$TARGET"
install -m 600 "$SRC/env" .env
install -m 600 "$SRC/login.json" loginserver/login.json
mkdir -p nginx/conf.d
install -m 644 "$SRC/nginx-default.conf" nginx/conf.d/default.conf

# Backups from before files.tar.gz existed have only the database and config.
if [ -f "$SRC/files.tar.gz" ]; then
  echo "Restoring uploads, TLS certificate and updater settings"
  tar -xzf "$SRC/files.tar.gz" --no-same-owner
  # The web container runs as uid 1001 and writes new banners here.
  if [ -d uploads ]; then sudo chown -R 1001:1001 uploads 2>/dev/null || chmod -R a+rwX uploads; fi
fi
if [ -f "$SRC/crontab" ]; then
  echo "The old host's crontab is in $SRC/crontab; install it with: crontab $SRC/crontab"
fi

echo "Starting MariaDB"
docker compose up -d mariadb
until [ "$(docker inspect -f '{{.State.Health.Status}}' eqemu-mariadb 2>/dev/null)" = "healthy" ]; do sleep 3; done

existing="$(docker exec eqemu-mariadb sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -uroot -N -e "SELECT COUNT(*) FROM \`$MARIADB_DATABASE\`.login_accounts" 2>/dev/null' || echo 0)"
if [ "${existing:-0}" -gt 0 ] && [ "$FORCE" != "--force" ]; then
  echo "The database already has $existing accounts. Re-run with --force to replace it."
  exit 1
fi

echo "Loading database dump"
gunzip -c "$SRC/eqemu_login.sql.gz" | docker exec -i eqemu-mariadb sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot'
docker exec eqemu-mariadb sh -c 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -uroot -N -e "SELECT CONCAT(COUNT(*), \" accounts restored\") FROM \`$MARIADB_DATABASE\`.login_accounts"'

# Volumes: create the containers (not started) so compose makes their volumes,
# then unpack into them through a throwaway container.
if [ -f "$SRC/loginserver-data.tar.gz" ]; then
  echo "Restoring the loginserver data volume (opcode files)"
  docker compose create loginserver
  docker run --rm --volumes-from eqemu-loginserver -v "$SRC:/src:ro" alpine:3.20 \
    tar -xzf /src/loginserver-data.tar.gz -C /opt/loginserver/data
fi
# Prometheus history comes in a separate archive (prometheus-backup-*.7z);
# extract its prometheus-data.tar next to this script to have it restored.
PROM_TAR="$(ls "$SRC"/prometheus-backup-*/prometheus-data.tar "$SRC"/prometheus-data.tar 2>/dev/null | head -n 1 || true)"
if [ -n "$PROM_TAR" ]; then
  echo "Restoring Prometheus history from $PROM_TAR"
  docker compose create prometheus
  docker run --rm --volumes-from eqemu-prometheus -v "$PROM_TAR:/src/prometheus-data.tar:ro" alpine:3.20 \
    sh -c 'tar -xf /src/prometheus-data.tar -C /prometheus && chown -R 65534:65534 /prometheus'
else
  echo "No prometheus-data.tar found: Prometheus starts with empty history."
  echo "To keep it, extract the matching prometheus-backup-*.7z next to restore.sh and re-run with --force."
fi

echo "Starting the rest of the stack"
docker compose up -d
docker compose ps
