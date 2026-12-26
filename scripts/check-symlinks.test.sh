#!/usr/bin/env bash
# Shell test for check-symlinks.sh against throwaway git repositories (no network needed).
# Usage: scripts/check-symlinks.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/check-symlinks.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILS=0
check() { # description, condition result (0 = ok)
  if [[ "$2" -eq 0 ]]; then echo "ok   - $1"; else echo "FAIL - $1"; FAILS=$((FAILS + 1)); fi
}

new_repo() { # name
  mkdir -p "$TMP/$1"
  git -C "$TMP/$1" init -q
  git -C "$TMP/$1" config user.email t@example.com
  git -C "$TMP/$1" config user.name t
  echo content > "$TMP/$1/file.txt"
  git -C "$TMP/$1" add file.txt
}

run() { # repo-dir -> sets RC and OUT
  set +e
  OUT="$(bash "$SCRIPT" "$1" 2>&1)"
  RC=$?
  set -e
}

new_repo clean
run "$TMP/clean"
check "passes without symlinks" "$((RC != 0))"

new_repo linked
ln -s file.txt "$TMP/linked/link"
git -C "$TMP/linked" add link
run "$TMP/linked"
check "fails on a tracked symlink" "$((RC == 0))"
check "names the path" "$([[ "$OUT" == *"tracked symlink: link"* ]] && echo 0 || echo 1)"
check "names the reason" "$([[ "$OUT" == *Portainer* ]] && echo 0 || echo 1)"

new_repo spaced
mkdir -p "$TMP/spaced/dir with space"
ln -s ../file.txt "$TMP/spaced/dir with space/my link"
git -C "$TMP/spaced" add .
run "$TMP/spaced"
check "fails on a symlink path with spaces" "$((RC == 0))"
check "prints the full spaced path" "$([[ "$OUT" == *"dir with space/my link"* ]] && echo 0 || echo 1)"

new_repo untracked
ln -s file.txt "$TMP/untracked/link"
run "$TMP/untracked"
check "ignores an untracked symlink" "$((RC != 0))"

mkdir -p "$TMP/notrepo"
run "$TMP/notrepo"
check "fails with exit 2 when git cannot list the files" "$([[ "$RC" -eq 2 && "$OUT" == *"could not list tracked files"* ]] && echo 0 || echo 1)"

if [[ "$FAILS" -gt 0 ]]; then echo "$FAILS failed"; exit 1; fi
echo "all passed"
