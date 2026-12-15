#!/usr/bin/env bash
# Release helper: fast-forward the `prd` branch to the current origin/dev, but only when CI is green on
# that exact commit, then watch the release.yml run that the push starts. Run it by hand from a checkout
# whose origin is the GitHub repository; it is never run by an agent or by CI.
#
# Usage:
#   scripts/release.sh          dry run: checks everything, prints the commit, the range and the exact
#                               push command, pushes nothing
#   scripts/release.sh --push   runs that push, then waits for and watches release.yml
#   scripts/release.sh -h       this help
#
# Checks (any failure refuses with a message and a non-zero exit):
#   - git and gh (GitHub CLI) are installed and `gh auth status` succeeds
#   - origin is a GitHub URL; remote.origin.pushurl, url.<x>.pushInsteadOf and url.<x>.insteadOf must not
#     redirect pushes or fetches (`git remote get-url [--push] origin` must equal the raw remote.origin.url;
#     an insteadOf rule that matches the origin URL is refused and named)
#   - CI rule: the newest ci.yml push run on the origin/dev commit succeeded and no run on it is still
#     pending. ci.yml skips every job for a 'Merge pull request #N' head, so there the ci.yml pull_request
#     run on the merge's second parent (the PR head) must have succeeded instead
#   - prd only moves forward: it must be an ancestor of origin/dev (missing prd is created, equal prd
#     means nothing to release and exits 0)
# The only push is `git push --no-follow-tags origin <sha>:refs/heads/prd`: no force, no tags.
#
# Environment (all optional):
#   RELEASE_REPO          repository to operate on (default: the checkout this script lives in)
#   RELEASE_WAIT_SECONDS  how long to wait for the release.yml run to appear after the push (default 300)
#   RELEASE_POLL_SECONDS  pause between polls, may be fractional (default 10)
#   RELEASE_TEST_ALLOW_LOCAL_PATH  test seam for scripts/release.test.sh only: an absolute path of an existing
#                         local directory (a bare repo). When origin is rewritten to exactly that path, the
#                         insteadOf refusal is skipped. Anything else (a URL, user@host:path, a relative path)
#                         is rejected, so it can never allow-list a remote. Never set it for a real release.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WAIT_SECONDS="${RELEASE_WAIT_SECONDS:-300}"
POLL_SECONDS="${RELEASE_POLL_SECONDS:-10}"
CI_FIELDS='[.databaseId, .status, (if (.conclusion // "") == "" then "none" else .conclusion end), .event, .headSha, .url] | map(tostring) | join("\t")'

die() { echo "release: $*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p;}' "${BASH_SOURCE[0]}"; }

PUSH=0
case "${1:-}" in
  "") ;;
  --push) PUSH=1 ;;
  -h | --help) usage; exit 0 ;;
  *) echo "release: unknown argument: $1" >&2; usage >&2; exit 2 ;;
esac
[[ $# -le 1 ]] || { echo "release: too many arguments" >&2; usage >&2; exit 2; }
[[ "$WAIT_SECONDS" =~ ^[0-9]+$ ]] || die "RELEASE_WAIT_SECONDS must be a whole number"
[[ "$POLL_SECONDS" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "RELEASE_POLL_SECONDS must be a number"

ERRFILE="$(mktemp)"
trap 'rm -f "$ERRFILE"' EXIT

# --- preflight ---------------------------------------------------------------------------------
command -v git > /dev/null 2>&1 || die "git not found on PATH"
command -v gh > /dev/null 2>&1 || die "gh not found on PATH: install gh (https://cli.github.com) and run gh auth login"
cd "${RELEASE_REPO:-$ROOT}"
git rev-parse --git-dir > /dev/null 2>&1 || die "not a git checkout"
gh auth status > /dev/null 2>&1 || die "gh is not logged in: run gh auth login"

ORIGIN_URL="$(git config --get remote.origin.url || true)"
[[ -n "$ORIGIN_URL" ]] || die "no origin remote: run this from a GitHub checkout"
if [[ "$ORIGIN_URL" =~ ^https://github\.com/([^/]+)/([^/]+)$ ||
  "$ORIGIN_URL" =~ ^git@github\.com:([^/]+)/([^/]+)$ ||
  "$ORIGIN_URL" =~ ^ssh://git@github\.com/([^/]+)/([^/]+)$ ]]; then
  OWNER="${BASH_REMATCH[1]}"
  REPO="${BASH_REMATCH[2]%.git}"
else
  die "origin ($ORIGIN_URL) is not a GitHub URL: run this from a GitHub checkout"
fi
[[ "$OWNER" =~ ^[A-Za-z0-9._-]+$ && "$REPO" =~ ^[A-Za-z0-9._-]+$ ]] || die "unexpected owner/repo in origin URL"
SLUG="$OWNER/$REPO"

# A push URL or a pushInsteadOf rule could send the push somewhere other than the repo CI was checked on.
if git config --get remote.origin.pushurl > /dev/null 2>&1; then
  die "remote.origin.pushurl is set: the push would not go to $SLUG; unset it first"
fi
while read -r key prefix; do
  [[ -n "${key:-}" && -n "${prefix:-}" ]] || continue
  if [[ "$ORIGIN_URL" == "$prefix"* ]]; then
    die "git setting $key = $prefix would redirect the push away from $SLUG; remove that rule first"
  fi
done < <(git config --get-regexp '^url\..*\.pushinsteadof$' || true)

# A plain insteadOf rule rewrites fetch and push alike: git would use another URL than the raw origin.
ALLOW_PATH="${RELEASE_TEST_ALLOW_LOCAL_PATH:-}"
if [[ -n "$ALLOW_PATH" ]]; then
  [[ "$ALLOW_PATH" == /* && "$ALLOW_PATH" != *://* && -d "$ALLOW_PATH" ]] ||
    die "RELEASE_TEST_ALLOW_LOCAL_PATH must be an absolute path of an existing local directory"
fi
for mode in fetch push; do
  if [[ "$mode" == push ]]; then
    EFFECTIVE_URL="$(git remote get-url --push origin 2> /dev/null || true)"
  else
    EFFECTIVE_URL="$(git remote get-url origin 2> /dev/null || true)"
  fi
  [[ -n "$EFFECTIVE_URL" ]] || die "cannot resolve the $mode URL of origin"
  [[ "$EFFECTIVE_URL" != "$ORIGIN_URL" ]] || continue
  [[ -z "$ALLOW_PATH" || "$EFFECTIVE_URL" != "$ALLOW_PATH" ]] || continue
  RULE=""
  while read -r key prefix; do
    [[ -n "${key:-}" && -n "${prefix:-}" ]] || continue
    if [[ "$ORIGIN_URL" == "$prefix"* ]]; then RULE="git setting $key = $prefix"; break; fi
  done < <(git config --get-regexp '^url\..*\.insteadof$' || true)
  die "${RULE:-a git URL rewrite} would send the $mode of origin to $EFFECTIVE_URL instead of $SLUG; remove that rule first"
done

# --- what to release ---------------------------------------------------------------------------
git fetch --prune origin > /dev/null 2>&1 || die "git fetch origin failed"
SHA="$(git rev-parse --verify -q 'origin/dev^{commit}')" || die "origin/dev not found"
SUBJECT="$(git log -1 --format=%s "$SHA")"

# ci_runs <event> <sha>: prints "id status conclusion event headSha url" lines, newest first.
ci_runs() {
  local out
  if ! out="$(gh run list --repo "$SLUG" --workflow ci.yml --event "$1" --commit "$2" --limit 20 \
    --json databaseId,status,conclusion,event,headSha,url --jq ".[] | $CI_FIELDS" 2> "$ERRFILE")"; then
    die "gh run list failed for ci.yml ($1) on $2: $(tr '\n' ' ' < "$ERRFILE")"
  fi
  printf '%s\n' "$out" | while IFS=$'\t' read -r id status conclusion event head url; do
    if [[ -n "$id" && "$head" == "$2" && "$event" == "$1" ]]; then printf '%s %s %s %s\n' "$id" "$status" "$conclusion" "$url"; fi
  done
}

# require_green <event> <sha> <label>
require_green() {
  local runs first=1 id status conclusion url
  runs="$(ci_runs "$1" "$2")"
  [[ -n "$runs" ]] || die "no $3 CI run found for $2: wait for ci.yml to run and finish"
  while read -r id status conclusion url; do
    [[ "$status" == completed ]] || die "CI is not finished for $2 ($3): run $id is $status ($url)"
  done <<< "$runs"
  while read -r id status conclusion url; do
    if [[ $first -eq 1 && "$conclusion" != success ]]; then
      die "CI is not green for $2 ($3): run $id concluded $conclusion ($url)"
    fi
    first=0
  done <<< "$runs"
  echo "CI green for $2 ($3)"
}

if [[ "$SUBJECT" =~ ^Merge\ pull\ request\ \#([0-9]+) ]]; then
  PR="${BASH_REMATCH[1]}"
  PR_HEAD="$(git rev-parse --verify -q "$SHA^2")" || die "$SHA says merge of PR #$PR but has no second parent"
  require_green pull_request "$PR_HEAD" "pull_request, PR #$PR head"
else
  require_green push "$SHA" push
fi

PRD="$(git rev-parse --verify -q 'refs/remotes/origin/prd^{commit}' || true)"
if [[ -n "$PRD" ]]; then
  if [[ "$PRD" == "$SHA" ]]; then echo "nothing to release: prd is already at $SHA"; exit 0; fi
  if ! git merge-base --is-ancestor "$PRD" "$SHA"; then
    echo "release: prd has commits that are not in origin/dev; refusing (prd must only fast-forward):" >&2
    git log --oneline "$SHA..$PRD" >&2
    exit 1
  fi
  RANGE="${PRD}..${SHA}"
else
  RANGE="creates prd"
fi

PUSH_CMD=(git push --no-follow-tags origin "$SHA:refs/heads/prd")
echo "origin/dev: $SHA"
echo "subject:    $SUBJECT"
echo "range:      $RANGE"
if [[ -n "$PRD" ]]; then git log --oneline "$PRD..$SHA"; fi
PUSH_TEXT="$(printf '%q ' "${PUSH_CMD[@]}")"
echo "+ ${PUSH_TEXT% }"
if [[ $PUSH -eq 0 ]]; then echo "dry run: nothing pushed; rerun with --push to release"; exit 0; fi

"${PUSH_CMD[@]}" || die "push failed"

# --- watch the release run ---------------------------------------------------------------------
RUN_ID=""
LAST_ERR=""
deadline=$((SECONDS + WAIT_SECONDS))
while :; do
  if out="$(gh run list --repo "$SLUG" --workflow release.yml --branch prd --commit "$SHA" --limit 1 \
    --json databaseId --jq '.[0].databaseId // empty' 2> "$ERRFILE")"; then
    RUN_ID="$out"
    [[ -z "$RUN_ID" ]] || break
  else
    LAST_ERR="$(tr '\n' ' ' < "$ERRFILE")"
  fi
  ((SECONDS < deadline)) || break
  sleep "$POLL_SECONDS"
done
[[ -n "$RUN_ID" ]] || die "no release.yml run for $SHA appeared within ${WAIT_SECONDS}s${LAST_ERR:+ (last gh error: $LAST_ERR)}; check the Actions tab"
[[ "$RUN_ID" =~ ^[0-9]+$ ]] || die "unexpected release run id from gh: refusing to use it"
echo "watching release.yml run $RUN_ID"
gh run watch "$RUN_ID" --repo "$SLUG" --exit-status || die "release.yml run $RUN_ID failed"
echo "released $SHA"
