#!/usr/bin/env bash
# Back up the production stack: a pg_dump (custom format) of the db service and a tar.gz of the
# storage volume, into <BACKUP_DIR>/<UTC timestamp>/. Prunes backups older than BACKUP_KEEP_DAYS.
#
# Environment (all optional):
#   BACKUP_DIR           target directory (default <repo root>/backups)
#   BACKUP_KEEP_DAYS     delete backups older than this many days (default 14); the newest is kept
#   COMPOSE_FILE         compose file (default docker-compose.prod.yml next to scripts/)
#   COMPOSE_PROJECT_NAME compose project; set it if the stack is not named after its directory
#   RUMBO_ENV_FILE and COMPOSE_ENV_FILES
#                        a custom env file needs both: the first is what the compose file reads,
#                        the second is what `docker compose --env-file` would get
#
# Restore is deliberately not scripted (it is destructive): see the README. The database credentials
# come from the db container's own environment, so this script never sees a password.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export COMPOSE_FILE="${COMPOSE_FILE:-$ROOT/docker-compose.prod.yml}"
umask 077
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
STORAGE_PATH=/var/lib/rumbo/storage

die() { echo "backup: $*" >&2; exit 1; }
[[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || die "BACKUP_KEEP_DAYS must be a whole number of days"
[[ -n "$(docker compose ps -q --status running db)" ]] || die "the db service is not running (start the stack first)"
API_ID="$(docker compose ps -a -q api | head -n 1)"
[[ -n "$API_ID" ]] || die "no api container found (the storage volume is mounted through it); run the stack once first"
DB_ID="$(docker compose ps -q --status running db)"
# Any image with tar will do; reuse the db image, which is already on this host.
TAR_IMAGE="$(docker inspect --format '{{.Config.Image}}' "$DB_ID")"

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PARTIAL="$BACKUP_DIR/.partial-$STAMP"
FINAL="$BACKUP_DIR/$STAMP"
[[ ! -e "$FINAL" ]] || die "$FINAL already exists"
# A failed run must not leave something that looks like a complete backup.
mkdir -m 700 "$PARTIAL"
trap 'rm -rf "$PARTIAL"' EXIT

echo "backup: dumping the database"
docker compose exec -T db sh -c 'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$PARTIAL/db.dump"
[[ -s "$PARTIAL/db.dump" ]] || die "the database dump is empty"

echo "backup: archiving the storage volume"
docker run --rm --entrypoint tar --volumes-from "$API_ID:ro" "$TAR_IMAGE" czf - -C "$STORAGE_PATH" . > "$PARTIAL/storage.tar.gz"
[[ -s "$PARTIAL/storage.tar.gz" ]] || die "the storage archive is empty"

mv "$PARTIAL" "$FINAL"
echo "backup: wrote $FINAL"

# Retention: complete backups older than KEEP_DAYS (never the newest), and stale partial dirs.
newest="$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*T*Z' | sort | tail -n 1)"
while IFS= read -r old; do
  [[ "$old" == "$newest" ]] && continue
  echo "backup: removing old backup $old"
  rm -rf "$old"
done < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*T*Z' -mtime "+$KEEP_DAYS")
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '.partial-*' -mtime +0 -exec rm -rf {} +

cat <<'MSG'
backup: done. NOT included: .env and RUMBO_SECRET_KEY. Store RUMBO_SECRET_KEY (and your .env)
separately and safely: without that key the encrypted API keys, documents and attachments in
this backup cannot be decrypted. Copy the backup directory off this machine as well.
MSG
