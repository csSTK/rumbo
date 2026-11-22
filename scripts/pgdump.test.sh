#!/usr/bin/env bash
# Shell test for pgdump.sh with a stub pg_dump on PATH that prints the PG* environment.
# Usage: scripts/pgdump.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/pgdump.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILS=0
check() { if [[ "$2" -eq 0 ]]; then echo "ok   - $1"; else echo "FAIL - $1"; FAILS=$((FAILS + 1)); fi; }

mkdir -p "$TMP/bin"
cat > "$TMP/bin/pg_dump" <<'STUB'
#!/usr/bin/env bash
echo "ARGS=$*"
for v in PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE PGSSLROOTCERT; do
  [[ -z "${!v+x}" ]] || echo "$v=${!v}"
done
STUB
chmod +x "$TMP/bin/pg_dump"

# run VAR=... : runs the script in a clean environment with only the given variables
run() { env -i PATH="$TMP/bin:/usr/bin:/bin" "$@" bash "$SCRIPT" 2>"$TMP/err.txt"; }
has() { grep -qxF -- "$1" <<< "$OUT"; }
lacks() { ! grep -q -- "^$1=" <<< "$OUT"; }

OUT="$(run DB_HOST=db.example DB_PASSWORD=pw)"
check "DB_* maps to PG* with defaults" "$(has PGHOST=db.example && has PGPORT=5432 && has PGUSER=rumbo && has PGPASSWORD=pw && has PGDATABASE=rumbo && lacks PGSSLMODE && echo 0 || echo 1)"
check "pg_dump gets only -Fc, no credentials as arguments" "$(has 'ARGS=-Fc' && echo 0 || echo 1)"

OUT="$(run DB_HOST=h DB_PORT=6543 DB_USER=u DB_PASSWORD=p DB_NAME=n DB_SSLMODE=verify-full DB_SSLROOTCERT=/ca.pem)"
check "DB_SSLMODE and DB_SSLROOTCERT are passed" "$(has PGPORT=6543 && has PGUSER=u && has PGDATABASE=n && has PGSSLMODE=verify-full && has PGSSLROOTCERT=/ca.pem && echo 0 || echo 1)"

OUT="$(run DB_HOST=h DB_PASSWORD=p DB_SSLMODE=verify-full)"
check "verify-full without DB_SSLROOTCERT uses the system CAs" "$(has PGSSLROOTCERT=system && echo 0 || echo 1)"
OUT="$(run DB_HOST=h DB_PASSWORD=p DB_SSLMODE=verify-ca)"
check "verify-ca without DB_SSLROOTCERT does not set system" "$(lacks PGSSLROOTCERT && echo 0 || echo 1)"
OUT="$(run 'DATABASE_URL=postgresql+asyncpg://u:p@h/db?ssl=verify-full')"
check "verify-full from the URL also uses the system CAs" "$(has PGSSLROOTCERT=system && echo 0 || echo 1)"

rc=0; run DB_HOST=h >/dev/null || rc=$?
check "fails without DB_PASSWORD" "$([[ $rc -ne 0 ]] && grep -q DB_PASSWORD "$TMP/err.txt" && echo 0 || echo 1)"
rc=0; run DB_PASSWORD=p >/dev/null || rc=$?
check "fails without DB_HOST" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"

OUT="$(run 'DATABASE_URL=postgresql+asyncpg://us%40r:p%40s%3As%25%5Cw%2F%3F@h.example:6543/mydb?ssl=require')"
check "URL: user decoded" "$(has 'PGUSER=us@r' && echo 0 || echo 1)"
check "URL: password with @ : % backslash / ? decoded" "$(has 'PGPASSWORD=p@s:s%\w/?' && echo 0 || echo 1)"
check "URL: host, port, database" "$(has PGHOST=h.example && has PGPORT=6543 && has PGDATABASE=mydb && echo 0 || echo 1)"
check "URL: ssl=require" "$(has PGSSLMODE=require && echo 0 || echo 1)"

OUT="$(run 'DATABASE_URL=postgresql://u:p@h/db')"
check "URL without port or ssl" "$(has PGHOST=h && lacks PGPORT && lacks PGSSLMODE && echo 0 || echo 1)"

OUT="$(run 'DATABASE_URL=postgresql+asyncpg://u:p@[2001:db8::1]:5433/db')"
check "URL: IPv6 host with port" "$(has PGHOST=2001:db8::1 && has PGPORT=5433 && echo 0 || echo 1)"
OUT="$(run 'DATABASE_URL=postgresql+asyncpg://u:p@[::1]/db')"
check "URL: IPv6 host without port" "$(has PGHOST=::1 && lacks PGPORT && echo 0 || echo 1)"

OUT="$(run 'DATABASE_URL=postgresql+asyncpg://u:p@h/db?ssl=true')"
check "ssl=true maps to require" "$(has PGSSLMODE=require && echo 0 || echo 1)"
OUT="$(run 'DATABASE_URL=postgresql+asyncpg://u:p@h/db?ssl=false')"
check "ssl=false maps to disable" "$(has PGSSLMODE=disable && echo 0 || echo 1)"
rc=0; run 'DATABASE_URL=postgresql+asyncpg://u:p@h/db?ssl=bogus' >/dev/null || rc=$?
check "unknown ssl value is rejected" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"

OUT="$(run 'DATABASE_URL=postgresql+asyncpg://u:p@h/db?ssl=prefer' DB_SSLMODE=verify-ca DB_SSLROOTCERT=/c.pem)"
check "DB_SSLMODE overrides the URL's ssl, like the app" "$(has PGSSLMODE=verify-ca && has PGSSLROOTCERT=/c.pem && echo 0 || echo 1)"

OUT="$(run 'DATABASE_URL=postgresql+asyncpg://u:p@h/db' DB_HOST=ignored DB_PASSWORD=ignored)"
check "DATABASE_URL wins over DB_*" "$(has PGHOST=h && has PGPASSWORD=p && echo 0 || echo 1)"
OUT="$(run DATABASE_URL= DB_HOST=db DB_PASSWORD=pw)"
check "empty DATABASE_URL counts as unset" "$(has PGHOST=db && echo 0 || echo 1)"

rc=0; run DATABASE_URL=nonsense >/dev/null || rc=$?
check "malformed DATABASE_URL is rejected" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"

if [[ "$FAILS" -eq 0 ]]; then echo "all passed"; else echo "$FAILS failed"; exit 1; fi
