#!/usr/bin/env bash
# Fails when the git repository tracks a symlink (git mode 120000).
# Portainer refuses to clone a repository that contains a symlink, so a tracked one stops production from updating.
# Usage: scripts/check-symlinks.sh [repo-dir]   (default: the repository this script lives in)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${1:-$HERE/..}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Stage the listing in a file first so a failing git fails the check instead of passing on empty output.
if ! git -C "$REPO" ls-files -s -z > "$TMP/files" 2> "$TMP/err"; then
  echo "check-symlinks: could not list tracked files in $REPO: $(cat "$TMP/err")" >&2
  exit 2
fi

found=0
# Entries are "<mode> <sha> <stage><TAB><path>", NUL-terminated (paths may contain spaces or newlines).
while IFS= read -r -d '' entry; do
  mode="${entry%% *}"
  if [[ "$mode" == "120000" ]]; then
    echo "check-symlinks: tracked symlink: ${entry#*$'\t'}" >&2
    found=$((found + 1))
  fi
done < "$TMP/files"

if [[ "$found" -gt 0 ]]; then
  echo "check-symlinks: $found tracked symlink(s). Portainer refuses to clone a repository that contains a symlink, so production would stop updating. Untrack it (git rm --cached <path>) and ignore it; generate it at build time instead." >&2
  exit 1
fi
echo "check-symlinks: no tracked symlinks"
