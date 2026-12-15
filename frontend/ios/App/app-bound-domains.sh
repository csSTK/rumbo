#!/bin/sh
# Run Script build phase: writes WKAppBoundDomains into the built Info.plist from RUMBO_IOS_SERVER_DOMAINS.
# An Xcode build setting cannot become a plist array, so the comma list is split here. `*.host` entries lose the
# `*.` (a listed domain also covers its subdomains), `localhost` is always listed for the bundled shell origin, an
# empty list allows no server. WKAppBoundDomains takes at most 10 plain domains: anything else fails the build.
set -eu

PLIST="${RUMBO_PLIST:-${TARGET_BUILD_DIR:-}/${INFOPLIST_PATH:-}}"
PLISTBUDDY="${PLISTBUDDY:-/usr/libexec/PlistBuddy}"
[ -f "$PLIST" ] || { echo "error: Info.plist not found at $PLIST" >&2; exit 1; }

domains="localhost"
count=1
OLD_IFS="$IFS"
IFS=','
list=$(printf '%s' "${RUMBO_IOS_SERVER_DOMAINS:-}" | tr 'A-Z' 'a-z')
for raw in $list; do
  IFS="$OLD_IFS"
  d="${raw#"${raw%%[![:space:]]*}"}"
  d="${d%"${d##*[![:space:]]}"}"
  d="${d#\*.}"
  IFS=','
  [ -n "$d" ] || continue
  case "$d" in
    *[!a-z0-9.-]* | .* | *. | *..* | -* | *.-* | *-.*)
      echo "error: RUMBO_IOS_SERVER_DOMAINS entry '$raw' is not a plain domain" >&2; exit 1 ;;
  esac
  case " $domains " in *" $d "*) continue ;; esac
  domains="$domains $d"
  count=$((count + 1))
done
IFS="$OLD_IFS"

if [ "$count" -gt 10 ]; then
  echo "error: WKAppBoundDomains allows at most 10 domains (localhost + $((count - 1)) servers)" >&2
  exit 1
fi

"$PLISTBUDDY" -c "Delete :WKAppBoundDomains" "$PLIST" 2>/dev/null || true
"$PLISTBUDDY" -c "Add :WKAppBoundDomains array" "$PLIST"
i=0
for d in $domains; do
  "$PLISTBUDDY" -c "Add :WKAppBoundDomains:$i string $d" "$PLIST"
  i=$((i + 1))
done
