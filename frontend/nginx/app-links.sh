#!/bin/sh
# Renders the app-link association files for the native iOS/Android apps at container start.
# Run by the nginx image's /docker-entrypoint.d/ hook as the non-root user. Env (all optional):
#   RUMBO_IOS_APP_IDS          comma-separated TEAMID.bundle.id values
#   RUMBO_ANDROID_PACKAGE      Android application id
#   RUMBO_ANDROID_CERT_SHA256  comma-separated signing certificate SHA-256 fingerprints
# Unset (or invalid) values write no file, and nginx then answers 404 for that path.
# Values are validated against a strict pattern, never passed through unchecked, so they cannot
# break out of the JSON.
set -eu

OUT="${RUMBO_APP_LINKS_DIR:-/tmp/rumbo-app-links}"
WK="$OUT/.well-known"
mkdir -p "$WK"
rm -f "$WK/apple-app-site-association" "$WK/assetlinks.json"

# list_json <comma-separated> <ERE a valid item matches>: prints "a","b" or fails when empty/invalid.
list_json() {
  out=""
  pattern=$2
  oldifs=$IFS
  IFS=','
  # shellcheck disable=SC2086
  set -f
  set -- $1
  set +f
  IFS=$oldifs
  for item in "$@"; do
    item=$(printf '%s' "$item" | tr -d ' \t\r\n')
    [ -n "$item" ] || continue
    if ! printf '%s' "$item" | grep -Eq "^($pattern)\$"; then
      echo "rumbo app-links: ignoring invalid value '$item'" >&2
      return 1
    fi
    out="${out:+$out,}\"$item\""
  done
  [ -n "$out" ] || return 1
  printf '%s' "$out"
}

if ids=$(list_json "${RUMBO_IOS_APP_IDS:-}" '[A-Za-z0-9]{10}\.[A-Za-z0-9._-]+'); then
  printf '{"applinks":{"details":[{"appIDs":[%s],"components":[{"/":"/login/confirm*"}]}]}}\n' "$ids" \
    >"$WK/apple-app-site-association"
fi

pkg="${RUMBO_ANDROID_PACKAGE:-}"
case $pkg in *[!A-Za-z0-9_.]*) echo "rumbo app-links: invalid RUMBO_ANDROID_PACKAGE" >&2; pkg="" ;; esac
if [ -n "$pkg" ] && printf '%s' "$pkg" | grep -Eq '^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$' \
  && fps=$(list_json "${RUMBO_ANDROID_CERT_SHA256:-}" '([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}'); then
  printf '[{"relation":["delegate_permission/common.handle_all_urls"],"target":{"namespace":"android_app","package_name":"%s","sha256_cert_fingerprints":[%s]}}]\n' "$pkg" "$fps" \
    >"$WK/assetlinks.json"
elif [ -n "$pkg" ]; then
  echo "rumbo app-links: assetlinks.json not written (need a valid package and fingerprints)" >&2
fi
