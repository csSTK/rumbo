#!/usr/bin/env bash
# Back up the production stack: a pg_dump (custom format) of the configured database and a tar.gz
# of the storage volume, into <BACKUP_DIR>/<UTC timestamp>/. Prunes backups older than BACKUP_KEEP_DAYS.
#
# Database modes (auto-detected: bundled when the `db` service is running, else external):
#   bundled   pg_dump inside the db container (`--profile db`)
#   external  pg_dump in a throwaway `pgdump` client container (compose profile `backup`) on the
#             compose network, reading DB_* / DATABASE_URL / DB_SSLMODE from the env file. Its
#             pg_dump major must be >= the server's: set PG_CLIENT_IMAGE (e.g. postgis/postgis:17-3.5)
#             for a newer server; pg_dump refuses an older client.
#
# Environment (all optional):
#   BACKUP_DIR           target directory (default <repo root>/backups)
#   BACKUP_KEEP_DAYS     delete backups older than this many days (default 14); the newest is kept
#   BACKUP_DB_MODE      bundled | external (default: auto-detect)
#   COMPOSE_FILE         compose file (default docker-compose.prod.yml next to scripts/)
#   COMPOSE_PROJECT_NAME compose project; set it if the stack is not named after its directory
#   RUMBO_ENV_FILE and COMPOSE_ENV_FILES
#                        a custom env file needs both: the first is what the compose file reads,
#                        the second is what `docker compose --env-file` would get
#
# Restore is deliberately not scripted (it is destructive): see the README. The database credentials
# come from the db container's or the pgdump container's own environment (env file), so this script
# never sees a password and none is ever on a command line.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export COMPOSE_FILE="${COMPOSE_FILE:-$ROOT/docker-compose.prod.yml}"
umask 077
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
STORAGE_PATH=/var/lib/rumbo/storage

die() { echo "backup: $*" >&2; exit 1; }
[[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || die "BACKUP_KEEP_DAYS must be a whole number of days"
DB_MODE="${BACKUP_DB_MODE:-}"
if [[ -z "$DB_MODE" ]]; then
  if [[ -n "$(docker compose ps -q --status running db)" ]]; then DB_MODE=bundled; else DB_MODE=external; fi
fi
[[ "$DB_MODE" == bundled || "$DB_MODE" == external ]] || die "BACKUP_DB_MODE must be bundled or external"
if [[ "$DB_MODE" == bundled ]]; then
  [[ -n "$(docker compose ps -q --status running db)" ]] || die "the db service is not running (start the stack with --profile db first)"
fi
API_ID="$(docker compose ps -a -q api | head -n 1)"
[[ -n "$API_ID" ]] || die "no api container found (the storage volume is mounted through it); run the stack once first"
# Any image with tar will do; reuse the backend image, which is already on this host.
TAR_IMAGE="$(docker inspect --format '{{.Config.Image}}' "$API_ID")"

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PARTIAL="$BACKUP_DIR/.partial-$STAMP"
FINAL="$BACKUP_DIR/$STAMP"
[[ ! -e "$FINAL" ]] || die "$FINAL already exists"
# A failed run must not leave something that looks like a complete backup.
mkdir -m 700 "$PARTIAL"
trap 'rm -rf "$PARTIAL"' EXIT

echo "backup: dumping the database ($DB_MODE)"
if [[ "$DB_MODE" == bundled ]]; then
  docker compose exec -T db sh -c 'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$PARTIAL/db.dump"
else
  docker compose --profile backup run --rm --no-deps -T pgdump > "$PARTIAL/db.dump"
fi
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
