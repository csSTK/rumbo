#!/usr/bin/env bash
# Shell test for backup.sh with a stubbed `docker` on PATH (no Docker, database or network needed).
# Usage: scripts/backup.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/backup.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILS=0
check() { # description, condition result (0 = ok)
  if [[ "$2" -eq 0 ]]; then echo "ok   - $1"; else echo "FAIL - $1"; FAILS=$((FAILS + 1)); fi
}

mkdir -p "$TMP/bin"
# Fake docker: DB_DOWN file -> db not running; FAIL_TAR file -> the storage tar fails.
cat > "$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$STUB_LOG"
case "$*" in
  "compose ps -q --status running db") [[ -e "$STUB_DIR/DB_DOWN" ]] || echo dbid ;;
  "compose ps -a -q api") echo apiid ;;
  "compose exec -T db "*) [[ -e "$STUB_DIR/EMPTY_DUMP" ]] || printf 'PGDMP-fake' ;;
  "inspect --format {{.Config.Image}} dbid") echo postgis/postgis:16-3.5 ;;
  "run "*) [[ -e "$STUB_DIR/FAIL_TAR" ]] && exit 1; printf 'tar-fake' ;;
  *) echo "unexpected docker call: $*" >&2; exit 99 ;;
esac
STUB
chmod +x "$TMP/bin/docker"
export STUB_DIR="$TMP" STUB_LOG="$TMP/calls.log" PATH="$TMP/bin:$PATH"
export BACKUP_DIR="$TMP/backups"

run() { "$SCRIPT" >"$TMP/out.txt" 2>&1; }

# 1. happy path: timestamped dir with dump and storage archive
rc=0; run || rc=$?
check "succeeds against a running stack" "$rc"
dirs=("$BACKUP_DIR"/20*)
check "creates exactly one timestamped dir" "$([[ ${#dirs[@]} -eq 1 && -d ${dirs[0]} ]] && echo 0 || echo 1)"
check "writes the database dump" "$([[ -s ${dirs[0]}/db.dump ]] && echo 0 || echo 1)"
check "writes the storage archive" "$([[ -s ${dirs[0]}/storage.tar.gz ]] && echo 0 || echo 1)"
check "backup dir is 700 and files are 600" "$([[ "$(stat -c %a "$BACKUP_DIR") $(stat -c %a "${dirs[0]}/db.dump") $(stat -c %a "${dirs[0]}/storage.tar.gz")" == "700 600 600" ]] && echo 0 || echo 1)"
check "overrides the tar entrypoint" "$(grep -q -- '--entrypoint tar' "$TMP/calls.log" && echo 0 || echo 1)"
check "mounts the storage volume read-only" "$(grep -q -- '--volumes-from apiid:ro' "$TMP/calls.log" && echo 0 || echo 1)"
check "reminds about RUMBO_SECRET_KEY" "$(grep -q RUMBO_SECRET_KEY "$TMP/out.txt" && echo 0 || echo 1)"
check "leaves no partial dir" "$([[ -z "$(find "$BACKUP_DIR" -maxdepth 1 -name '.partial-*')" ]] && echo 0 || echo 1)"

# 2. retention: old dirs go, the newest never does, stale partial dirs are cleaned
rm -rf "$BACKUP_DIR"; mkdir -p "$BACKUP_DIR/20200101T000000Z" "$BACKUP_DIR/20200102T000000Z" "$BACKUP_DIR/.partial-old" "$BACKUP_DIR/other"
touch -d '100 days ago' "$BACKUP_DIR/20200101T000000Z" "$BACKUP_DIR/20200102T000000Z" "$BACKUP_DIR/.partial-old" "$BACKUP_DIR/other"
rc=0; BACKUP_KEEP_DAYS=14 run || rc=$?
check "retention run succeeds" "$rc"
check "deletes old backups" "$([[ ! -e $BACKUP_DIR/20200101T000000Z && ! -e $BACKUP_DIR/20200102T000000Z ]] && echo 0 || echo 1)"
check "cleans stale partial dirs" "$([[ ! -e $BACKUP_DIR/.partial-old ]] && echo 0 || echo 1)"
check "ignores unrelated dirs" "$([[ -d $BACKUP_DIR/other ]] && echo 0 || echo 1)"
check "keeps the new backup" "$([[ -n "$(find "$BACKUP_DIR" -maxdepth 1 -name '20[2-9]*T*Z' -newer "$BACKUP_DIR/other")" ]] && echo 0 || echo 1)"

# 3. a failed run never deletes the newest existing backup, even when all are old
rm -rf "$BACKUP_DIR"; mkdir -p "$BACKUP_DIR/20200101T000000Z"; touch -d '100 days ago' "$BACKUP_DIR/20200101T000000Z"
touch "$TMP/FAIL_TAR"; rc=0; run || rc=$?; rm -f "$TMP/FAIL_TAR"
check "fails when the storage archive fails" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "failed run leaves no partial dir" "$([[ -z "$(find "$BACKUP_DIR" -maxdepth 1 -name '.partial-*')" ]] && echo 0 || echo 1)"
check "failed run leaves no complete-looking new dir" "$([[ "$(find "$BACKUP_DIR" -maxdepth 1 -name '20*' | wc -l)" -eq 1 ]] && echo 0 || echo 1)"
check "failed run keeps the old backup" "$([[ -d $BACKUP_DIR/20200101T000000Z ]] && echo 0 || echo 1)"

# 3b. empty pg_dump output fails the run
rm -rf "$BACKUP_DIR"; touch "$TMP/EMPTY_DUMP"; rc=0; run || rc=$?; rm -f "$TMP/EMPTY_DUMP"
check "fails on an empty database dump" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "empty dump leaves no backup dir" "$([[ -z "$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1)" ]] && echo 0 || echo 1)"

# 4. db not running
rm -rf "$BACKUP_DIR"; touch "$TMP/DB_DOWN"; rc=0; run || rc=$?; rm -f "$TMP/DB_DOWN"
check "fails when the db service is not running" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "names the problem" "$(grep -qi 'db' "$TMP/out.txt" && echo 0 || echo 1)"

if [[ "$FAILS" -eq 0 ]]; then echo "all passed"; else echo "$FAILS failed"; exit 1; fi
