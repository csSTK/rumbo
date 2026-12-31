#!/usr/bin/env bash
# Shell test for release.sh with a stubbed `gh` on PATH and local bare git repos (no network, no GitHub).
# The origin looks like a GitHub URL through a url.<bare>.insteadOf rule in a throwaway global git config,
# so real git fetches and pushes go to a bare repo in the temp dir and nowhere else. release.sh refuses
# such rewrites unless RELEASE_TEST_ALLOW_LOCAL_PATH names exactly that bare repo (run() sets it from $BARE).
# Usage: scripts/release.test.sh
set -euo pipefail

# The fake gh runs release.sh's --jq expressions with real jq (ubuntu runners ship it).
command -v jq > /dev/null 2>&1 || { echo "release.test.sh: jq not found on PATH (needed to run the gh stub's --jq)" >&2; exit 2; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/release.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILS=0
check() { # description, condition result (0 = ok)
  if [[ "$2" -eq 0 ]]; then echo "ok   - $1"; else echo "FAIL - $1"; FAILS=$((FAILS + 1)); fi
}
yes_if() { if "$@"; then echo 0; else echo 1; fi; } # run a condition, print 0 (ok) or 1 (fail)

# Isolated git: no user/system config, no network, fixed identity.
export HOME="$TMP/home" GIT_CONFIG_GLOBAL="$TMP/gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
mkdir -p "$HOME"

# Fake gh. Run lists come from JSON scenario files in $STUB_DIR (one run object per line, newest first),
# and --jq is applied to the JSON array with real jq, exactly as gh does, so the script's own expression
# decides the output format.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -o pipefail
echo "$*" >> "$STUB_LOG"
if [[ "$1 $2" == "auth status" ]]; then
  if [[ -e "$STUB_DIR/auth_fail" ]]; then echo "You are not logged into any GitHub hosts." >&2; exit 1; fi
  exit 0
fi
[[ " $* " == *" --repo csstk/rumbo "* ]] || { echo "gh stub: missing --repo csstk/rumbo: $*" >&2; exit 98; }
wf="" ev="" expr=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in
    --workflow) wf="${args[i + 1]}" ;;
    --event) ev="${args[i + 1]}" ;;
    --jq) expr="${args[i + 1]}" ;;
  esac
done
# gh applies --jq to the JSON it fetched; without --jq it prints the JSON as is
emit() { if [[ -n "$expr" ]]; then jq -r "$expr"; else cat; fi; }
case "$1 $2" in
  "run list")
    if [[ "$wf" == ci.yml ]]; then
      if [[ -e "$STUB_DIR/ci_fail" ]]; then cat "$STUB_DIR/ci_fail" >&2; exit 1; fi
      src="$STUB_DIR/ci_$ev.txt"; [[ -e "$src" ]] || src=/dev/null
      jq -s '.' "$src" | emit
      exit 0
    fi
    if [[ "$wf" == release.yml ]]; then
      n=0; [[ -e "$STUB_DIR/poll_count" ]] && n="$(cat "$STUB_DIR/poll_count")"
      echo $((n + 1)) > "$STUB_DIR/poll_count"
      fails=0; [[ -e "$STUB_DIR/release_fail_polls" ]] && fails="$(cat "$STUB_DIR/release_fail_polls")"
      empties=0; [[ -e "$STUB_DIR/release_empty_polls" ]] && empties="$(cat "$STUB_DIR/release_empty_polls")"
      if ((n < fails)); then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi
      if ((n < fails + empties)) || [[ -e "$STUB_DIR/release_never" ]]; then echo '[]' | emit; exit 0; fi
      id=555; [[ -e "$STUB_DIR/release_id" ]] && id="$(cat "$STUB_DIR/release_id")"
      # --arg keeps any text as a string, so a bad id reaches the script's own check
      jq -cn --arg id "$id" '[{databaseId: $id}]' | emit
      exit 0
    fi
    ;;
  "run watch")
    rc=0; [[ -e "$STUB_DIR/release_exit" ]] && rc="$(cat "$STUB_DIR/release_exit")"
    exit "$rc"
    ;;
esac
echo "unexpected gh call: $*" >&2; exit 99
STUB
chmod +x "$TMP/bin/gh"
export STUB_DIR="$TMP/stub" STUB_LOG="$TMP/calls.log"

# PATH without gh: symlinks to the few tools release.sh may use.
mkdir -p "$TMP/nogh"
for tool in git sleep date mktemp rm cat sed grep head dirname; do
  p="$(command -v "$tool" || true)"; [[ -n "$p" ]] && ln -sf "$p" "$TMP/nogh/$tool"
done

N=0
BARE="" WORK="" SHA=""
new_case() { # fresh bare origin + work clone (dev with two commits), stub dir reset
  N=$((N + 1)); local dir="$TMP/case$N"
  BARE="$dir/origin.git"; WORK="$dir/work"
  rm -rf "$STUB_DIR"; mkdir -p "$STUB_DIR"; : > "$STUB_LOG"
  git init -q --bare -b dev "$BARE"
  cat > "$GIT_CONFIG_GLOBAL" <<CFG
[url "$BARE"]
	insteadOf = https://github.com/csstk/rumbo.git
	insteadOf = https://github.com/csstk/rumbo
	insteadOf = git@github.com:csstk/rumbo.git
	insteadOf = ssh://git@github.com/csstk/rumbo.git
[advice]
	detachedHead = false
CFG
  git init -q -b dev "$WORK"
  git -C "$WORK" remote add origin https://github.com/csstk/rumbo.git
  git -C "$WORK" commit -q --allow-empty -m "first"
  git -C "$WORK" commit -q --allow-empty -m "second"
  git -C "$WORK" push -q origin dev
  SHA="$(git -C "$BARE" rev-parse refs/heads/dev)"
}
url_for() { echo "https://github.com/csstk/rumbo/actions/runs/$1"; }
ci_line() { # file event id status conclusion sha  (append: first line is the newest run; conclusion none = gh's "")
  local concl="$5"; [[ "$concl" == none ]] && concl=""
  jq -cn --arg id "$3" --arg ev "$2" --arg st "$4" --arg c "$concl" --arg sha "$6" --arg url "$(url_for "$3")" \
    '{databaseId: ($id | tonumber), status: $st, conclusion: $c, event: $ev, headSha: $sha, url: $url}' \
    >> "$STUB_DIR/ci_$2.txt"
}
green_ci() { ci_line x push 101 completed success "$SHA"; }
prd_at() { git -C "$WORK" push -q origin "$1:refs/heads/prd"; }
bare_prd() { git -C "$BARE" rev-parse --verify -q refs/heads/prd || true; }
tags_in_bare() { git -C "$BARE" tag | wc -l | tr -d ' '; }
calls() { grep -c -- "$1" "$STUB_LOG" || true; }

run() { # args to release.sh; output in $TMP/out.txt, fast polling by default
  (cd "$WORK" && RELEASE_REPO="$WORK" RELEASE_TEST_ALLOW_LOCAL_PATH="${SEAM-$BARE}" RELEASE_WAIT_SECONDS="${RELEASE_WAIT_SECONDS:-5}" RELEASE_POLL_SECONDS="${RELEASE_POLL_SECONDS:-0.1}" \
    PATH="${RUN_PATH:-$TMP/bin:$PATH}" "$BASH" "$SCRIPT" "$@") >"$TMP/out.txt" 2>&1
}
out_has() { grep -q "$@" "$TMP/out.txt"; }
nothing_pushed() { [[ -z "$(bare_prd)" && "$(tags_in_bare)" == 0 ]]; }

# 0. static guard: no history-rewriting or tag-pushing push forms, no config writes
# The $ ( { in the bracket expression are literal regex characters, not expansions.
# shellcheck disable=SC2016
bad="$(grep -nE -e '--force|--force-with-lease|--tags|--mirror|--all|(^|[[:space:]"'"'"'])\+[[:alnum:]$({"/_-]+:' "$SCRIPT" || true)"
bad="$bad$(grep -n 'git config' "$SCRIPT" | grep -vE 'git config --get( |-regexp )' || true)"
check "release.sh has no force, tags, mirror, all, '+' refspec or config write" "$([[ -z "$bad" ]] && echo 0 || echo 1)"

# 1. green CI + --push: prd == origin/dev, release watched, no tags
new_case; green_ci
# an annotated tag on the released sha plus push.followTags must still not reach the origin
git -C "$WORK" tag -a -m release v-test "$SHA"
printf '[push]\n\tfollowTags = true\n' >> "$GIT_CONFIG_GLOBAL"
rc=0; run --push || rc=$?
check "push succeeds when CI and release are green" "$rc"
check "prd is created at the origin/dev sha" "$([[ "$(bare_prd)" == "$SHA" ]] && echo 0 || echo 1)"
check "no tags reach the origin" "$([[ "$(tags_in_bare)" == 0 ]] && echo 0 || echo 1)"
check "watches the release run with --exit-status" "$(yes_if grep -q -- 'run watch 555 --repo csstk/rumbo --exit-status' "$STUB_LOG")"
check "queries CI for the exact sha" "$(yes_if grep -q -- "--workflow ci.yml.*--commit $SHA" "$STUB_LOG")"
cp "$TMP/out.txt" "$TMP/push_out.txt"

# 2. failing release run
new_case; green_ci; echo 1 > "$STUB_DIR/release_exit"
rc=0; run --push || rc=$?
check "failing release run exits non-zero" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "failing release run is reported" "$(yes_if out_has -i 'release.*fail')"

# 3. no release run appears in time
new_case; green_ci; touch "$STUB_DIR/release_never"
rc=0; RELEASE_WAIT_SECONDS=1 run --push || rc=$?
check "no release run in time exits non-zero" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "no release run in time says so" "$(yes_if out_has 'no release.yml run')"
check "no release run in time never calls run watch" "$([[ "$(calls 'run watch')" == 0 ]] && echo 0 || echo 1)"

# 4. transient gh failures while polling keep polling; the wait is far above any machine load
# (a found run ends it at once), so this case does not depend on wall-clock speed
new_case; green_ci; echo 2 > "$STUB_DIR/release_fail_polls"; echo 1 > "$STUB_DIR/release_empty_polls"
rc=0; RELEASE_WAIT_SECONDS=300 run --push || rc=$?
check "transient poll failures then success exits 0" "$rc"
check "polled more than the failing attempts" "$([[ "$(cat "$STUB_DIR/poll_count")" -ge 4 ]] && echo 0 || echo 1)"

# 5. non-numeric run id is refused
new_case; green_ci; echo '12; touch pwned' > "$STUB_DIR/release_id"
rc=0; run --push || rc=$?
check "non-numeric release run id exits non-zero" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "non-numeric release run id never reaches run watch" "$([[ "$(calls 'run watch')" == 0 ]] && echo 0 || echo 1)"

# 6. dry run pushes nothing and prints the exact push command
new_case; green_ci
rc=0; run || rc=$?
check "dry run exits 0" "$rc"
check "dry run pushes nothing" "$(yes_if nothing_pushed)"
check "dry run prints the sha" "$(yes_if out_has "$SHA")"
check "dry run prints the subject" "$(yes_if out_has 'second')"
check "dry run says prd is created" "$(yes_if out_has 'creates prd')"
check "dry run prints the push command" "$(yes_if out_has "^+ git push --no-follow-tags origin $SHA:refs/heads/prd\$")"
check "dry run does not watch a release" "$([[ "$(calls 'run watch')" == 0 ]] && echo 0 || echo 1)"
grep '^+ ' "$TMP/out.txt" | sed -E 's/[0-9a-f]{40}/SHA/' > "$TMP/dry_cmd.txt" || true
grep '^+ ' "$TMP/push_out.txt" | sed -E 's/[0-9a-f]{40}/SHA/' > "$TMP/push_cmd.txt" || true
check "--push runs the command the dry run printed" "$([[ -s "$TMP/dry_cmd.txt" ]] && cmp -s "$TMP/dry_cmd.txt" "$TMP/push_cmd.txt" && echo 0 || echo 1)"

# 7. red, pending and missing CI refuse
for state in "completed failure" "completed cancelled" "completed timed_out" "completed action_required" "in_progress none" "queued none"; do
  read -r st con <<< "$state"
  new_case; ci_line x push 202 "$st" "$con" "$SHA"
  rc=0; run --push || rc=$?
  check "CI '$state' refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
  check "CI '$state' pushes nothing" "$(yes_if nothing_pushed)"
  check "CI '$state' names the sha and run" "$(yes_if out_has "$SHA.*202\|202.*$SHA")"
done
new_case; ci_line x push 301 completed success "$SHA"; ci_line x push 300 in_progress none "$SHA"
rc=0; run --push || rc=$?
check "an older unfinished run refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
new_case; ci_line x push 501 in_progress none "$SHA"; ci_line x push 500 completed success "$SHA"
rc=0; run --push || rc=$?
check "a newer running run with an older green run refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "a newer running run with an older green run pushes nothing" "$(yes_if nothing_pushed)"
new_case; ci_line x push 401 completed failure "$SHA"; ci_line x push 400 completed success "$SHA"
rc=0; run --push || rc=$?
check "newest run red refuses even if an older run was green" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
new_case
rc=0; run --push || rc=$?
check "missing CI refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "missing CI says no run" "$(yes_if out_has 'no .*CI run')"
check "missing CI pushes nothing" "$(yes_if nothing_pushed)"

# 8. gh run list failure reports the gh error
new_case; echo "HTTP 401: Bad credentials" > "$STUB_DIR/ci_fail"
rc=0; run --push || rc=$?
check "gh run list failure exits non-zero" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "gh run list failure shows the gh error" "$(yes_if out_has 'Bad credentials')"
check "gh run list failure is not reported as no CI run" "$([[ "$(grep -c 'no .*CI run' "$TMP/out.txt" || true)" == 0 ]] && echo 0 || echo 1)"
check "gh run list failure pushes nothing" "$(yes_if nothing_pushed)"

# 9. 'Merge pull request #N' head
merge_head() {
  git -C "$WORK" checkout -q -b feat
  git -C "$WORK" commit -q --allow-empty -m "feature work"
  PARENT2="$(git -C "$WORK" rev-parse HEAD)"
  git -C "$WORK" checkout -q dev
  git -C "$WORK" merge -q --no-ff -m "Merge pull request #7 from csstk/feat" feat
  git -C "$WORK" push -q origin dev
  SHA="$(git -C "$BARE" rev-parse refs/heads/dev)"
}
new_case; merge_head; green_ci
rc=0; run --push || rc=$?
check "merge head: a green push run alone refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "merge head: refusal names the PR" "$(yes_if out_has '#7')"
check "merge head: refusal pushes nothing" "$(yes_if nothing_pushed)"
new_case; merge_head; green_ci; ci_line x pull_request 601 completed success "$PARENT2"
rc=0; run --push || rc=$?
check "merge head: green pull_request run on HEAD^2 is accepted" "$rc"
check "merge head: prd is the merge commit" "$([[ "$(bare_prd)" == "$SHA" ]] && echo 0 || echo 1)"
check "merge head: queries the pull_request run on HEAD^2" "$(yes_if grep -q -- "--event pull_request.*--commit $PARENT2" "$STUB_LOG")"
new_case; merge_head; ci_line x pull_request 602 completed failure "$PARENT2"
rc=0; run --push || rc=$?
check "merge head: red pull_request run refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
new_case; merge_head; ci_line x pull_request 603 completed success "$SHA"
rc=0; run --push || rc=$?
check "merge head: pull_request run on another sha refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "merge head: other-sha refusal pushes nothing" "$(yes_if nothing_pushed)"

# 10. prd diverged
new_case; green_ci
git -C "$WORK" checkout -q -b other HEAD~1; git -C "$WORK" commit -q --allow-empty -m "hotfix on prd"; prd_at other
OLD_PRD="$(bare_prd)"
rc=0; run --push || rc=$?
check "diverged prd refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "diverged prd lists the prd-only commit" "$(yes_if out_has 'hotfix on prd')"
check "diverged prd is left alone" "$([[ "$(bare_prd)" == "$OLD_PRD" ]] && echo 0 || echo 1)"

# 11. prd equal and prd behind
new_case; green_ci; prd_at "$SHA"
rc=0; run --push || rc=$?
check "prd equal exits 0" "$rc"
check "prd equal says nothing to release" "$(yes_if out_has 'nothing to release')"
check "prd equal does not watch a release" "$([[ "$(calls 'run watch')" == 0 ]] && echo 0 || echo 1)"
new_case; green_ci; prd_at "$SHA~1"; OLD_PRD="$(bare_prd)"
rc=0; run || rc=$?
check "prd behind: dry run exits 0" "$rc"
check "prd behind: dry run prints the commit range" "$(yes_if out_has "$OLD_PRD..$SHA")"
check "prd behind: dry run leaves prd" "$([[ "$(bare_prd)" == "$OLD_PRD" ]] && echo 0 || echo 1)"
rc=0; run --push || rc=$?
check "prd behind: push fast-forwards prd" "$([[ $rc -eq 0 && "$(bare_prd)" == "$SHA" ]] && echo 0 || echo 1)"

# 12. preflight refusals
new_case; green_ci
rc=0; RUN_PATH="$TMP/nogh" run --push || rc=$?
check "gh missing refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "gh missing tells to install gh" "$(yes_if out_has 'install gh')"
check "gh missing pushes nothing" "$(yes_if nothing_pushed)"
new_case; green_ci; touch "$STUB_DIR/auth_fail"
rc=0; run --push || rc=$?
check "gh not logged in refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "gh not logged in tells to run gh auth login" "$(yes_if out_has 'gh auth login')"
check "gh not logged in pushes nothing" "$(yes_if nothing_pushed)"
new_case; green_ci; git -C "$WORK" remote set-url origin "$BARE"
rc=0; run --push || rc=$?
check "non-GitHub origin refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "non-GitHub origin says to use a GitHub checkout" "$(yes_if out_has 'GitHub checkout')"
check "non-GitHub origin pushes nothing" "$(yes_if nothing_pushed)"
new_case; green_ci; git -C "$WORK" remote set-url origin https://gitlab.com/csstk/rumbo.git
rc=0; run --push || rc=$?
check "other host origin refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
new_case; green_ci; git -C "$WORK" config remote.origin.pushurl "$TMP/elsewhere.git"
rc=0; run --push || rc=$?
check "pushurl set refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "pushurl set pushes nothing" "$(yes_if nothing_pushed)"
new_case; green_ci; printf '[url "%s"]\n\tpushInsteadOf = https://github.com/csstk/\n' "$TMP/elsewhere" >> "$GIT_CONFIG_GLOBAL"
rc=0; run --push || rc=$?
check "matching pushInsteadOf refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "matching pushInsteadOf pushes nothing" "$(yes_if nothing_pushed)"
new_case; green_ci; printf '[url "%s"]\n\tpushInsteadOf = https://example.org/\n' "$TMP/elsewhere" >> "$GIT_CONFIG_GLOBAL"
rc=0; run --push || rc=$?
check "unrelated pushInsteadOf is fine" "$rc"

new_case; green_ci
rc=0; SEAM="" run --push || rc=$?
check "insteadOf rewrite of origin refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "insteadOf rewrite names the rule" "$(yes_if out_has 'insteadof = https://github.com/csstk/rumbo.git')"
check "insteadOf rewrite pushes nothing" "$(yes_if nothing_pushed)"
new_case; green_ci
rc=0; SEAM="$TMP" run --push || rc=$?
check "insteadOf rewrite to a path other than the allowed one refuses" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
new_case; green_ci
rc=0; SEAM="https://example.org/x" run --push || rc=$?
check "a URL as test seam is rejected" "$([[ $rc -ne 0 ]] && out_has 'absolute path' && echo 0 || echo 1)"
check "a URL as test seam pushes nothing" "$(yes_if nothing_pushed)"
new_case; green_ci; printf '[url "%s"]\n\tinsteadOf = https://example.org/\n' "$TMP/elsewhere" >> "$GIT_CONFIG_GLOBAL"
rc=0; run --push || rc=$?
check "unrelated insteadOf is fine" "$rc"

# 13. accepted GitHub URL forms, unknown args
for u in https://github.com/csstk/rumbo https://github.com/csstk/rumbo.git git@github.com:csstk/rumbo.git ssh://git@github.com/csstk/rumbo.git; do
  new_case; green_ci; git -C "$WORK" remote set-url origin "$u"
  rc=0; run || rc=$?
  check "accepts origin $u" "$rc"
done
new_case
rc=0; run --bogus || rc=$?
check "unknown argument exits non-zero" "$([[ $rc -ne 0 ]] && echo 0 || echo 1)"
check "unknown argument prints usage" "$(yes_if out_has -i 'usage')"
rc=0; run --help || rc=$?
check "--help exits 0 with usage" "$([[ $rc -eq 0 ]] && out_has -i 'usage' && echo 0 || echo 1)"

if [[ "$FAILS" -eq 0 ]]; then
  echo "all passed"
else
  echo "$FAILS failed"
  exit 1
fi
