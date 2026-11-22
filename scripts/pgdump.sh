#!/usr/bin/env bash
# pg_dump (custom format, to stdout) of the database configured by Rumbo's DB_* / DATABASE_URL /
# DB_SSLMODE / DB_SSLROOTCERT, the way the app reads them. Runs inside the `pgdump` compose service
# (see docker-compose.prod.yml, used by scripts/backup.sh). Credentials travel only as PG* environment
# variables of this process, never as arguments. DATABASE_URL wins over DB_*; DB_SSLMODE overrides
# the URL's ssl setting.
set -euo pipefail

die() { echo "pgdump: $*" >&2; exit 1; }

# Percent-decode without interpreting backslashes: encode them first, then turn %XX into \xXX.
dec() {
  local s="${1//\\/%5C}"
  printf '%b' "${s//%/\\x}"
}

map_ssl() { # asyncpg/libpq mode or true/false -> libpq sslmode
  case "$1" in
    true) echo require ;;
    false) echo disable ;;
    disable | allow | prefer | require | verify-ca | verify-full) echo "$1" ;;
    *) die "unsupported ssl value '$1' in DATABASE_URL" ;;
  esac
}

if [[ -n "${DATABASE_URL:-}" ]]; then
  [[ "$DATABASE_URL" == *://* ]] || die "DATABASE_URL is not a URL"
  rest="${DATABASE_URL#*://}"
  authority="${rest%%/*}"
  [[ "$rest" == */* ]] || die "DATABASE_URL has no database name"
  path="${rest#*/}"
  if [[ "$authority" == *@* ]]; then
    userinfo="${authority%@*}"
    hostport="${authority##*@}"
    PGUSER="$(dec "${userinfo%%:*}")"
    [[ "$userinfo" != *:* ]] || PGPASSWORD="$(dec "${userinfo#*:}")"
    export PGUSER
    [[ -z "${PGPASSWORD:-}" ]] || export PGPASSWORD
  else
    hostport="$authority"
  fi
  if [[ "$hostport" == \[* ]]; then # IPv6 literal: [::1] or [::1]:5432
    host="${hostport%%]*}"; host="${host#\[}"
    after="${hostport#*]}"
    port="${after#:}"
  else
    host="${hostport%%:*}"
    port=""
    [[ "$hostport" != *:* ]] || port="${hostport#*:}"
  fi
  [[ -n "$host" ]] || die "DATABASE_URL has no host"
  export PGHOST="$host"
  [[ -z "$port" ]] || export PGPORT="$port"
  PGDATABASE="$(dec "${path%%\?*}")"; export PGDATABASE
  if [[ "$path" == *\?* ]]; then
    query="${path#*\?}"
    IFS='&' read -r -a pairs <<< "$query"
    for kv in "${pairs[@]}"; do
      case "$kv" in
        ssl=* | sslmode=*) PGSSLMODE="$(map_ssl "${kv#*=}")"; export PGSSLMODE ;;
      esac
    done
  fi
else
  [[ -n "${DB_HOST:-}" ]] || die "set DB_HOST (or DATABASE_URL) in .env"
  [[ -n "${DB_PASSWORD:-}" ]] || die "set DB_PASSWORD (or DATABASE_URL) in .env"
  export PGHOST="$DB_HOST" PGPORT="${DB_PORT:-5432}" PGUSER="${DB_USER:-rumbo}" \
    PGPASSWORD="$DB_PASSWORD" PGDATABASE="${DB_NAME:-rumbo}"
fi
if [[ -n "${DB_SSLMODE:-}" ]]; then export PGSSLMODE="$DB_SSLMODE"; fi
if [[ -n "${DB_SSLROOTCERT:-}" ]]; then export PGSSLROOTCERT="$DB_SSLROOTCERT"; fi
# The app verifies against the system CAs; libpq 16+ does the same with sslrootcert=system (only
# valid for verify-full: verify-ca needs DB_SSLROOTCERT for backups).
if [[ "${PGSSLMODE:-}" == verify-full && -z "${PGSSLROOTCERT:-}" ]]; then export PGSSLROOTCERT=system; fi

exec pg_dump -Fc
