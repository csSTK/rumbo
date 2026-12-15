#!/usr/bin/env bash
# Shell test for visual-docker.sh with stubbed docker, node, npm, pnpm and chown on PATH (no Docker,
# Playwright or network needed). The docker stub runs the container command on the host in a temp
# directory, so the ownership step runs against the stubs. It cannot prove the real container works.
# Usage: frontend/e2e-config/visual-docker.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/visual-docker.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILS=0
check() { # description, condition result (0 = ok)
  if [[ "$2" -eq 0 ]]; then echo "ok   - $1"; else echo "FAIL - $1"; FAILS=$((FAILS + 1)); fi
}

mkdir -p "$TMP/bin" "$TMP/sandbox-bin" "$TMP/work"

# Fake docker: logs every call; for `run` it executes the container command (the arguments after
# the image) in $STUB_DIR/work with the -e variables exported.
cat > "$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
[[ "${1:-}" == run ]] || exit 0
shift
while [[ $# -gt 0 ]]; do
  case "$1" in
    mcr.microsoft.com/playwright:*) shift; break ;;
    -e) export "$2"; shift 2 ;;
    -v | -w) shift 2 ;;
    *) shift ;;
  esac
done
cd "$STUB_DIR/work" && "$@"
STUB

# Fake pnpm: `exec playwright test` fails when the FAIL_TESTS file exists.
cat > "$TMP/bin/pnpm" <<'STUB'
#!/usr/bin/env bash
echo "pnpm $*" >> "$STUB_LOG"
if [[ "$*" == "exec playwright test"* && -e "$STUB_DIR/FAIL_TESTS" ]]; then exit 1; fi
exit 0
STUB

cat > "$TMP/bin/npm" <<'STUB'
#!/usr/bin/env bash
echo "npm $*" >> "$STUB_LOG"
STUB

# Fake node: the Playwright version for @playwright/test, the pnpm version for packageManager.
cat > "$TMP/bin/node" <<'STUB'
#!/usr/bin/env bash
echo "node $*" >> "$STUB_LOG"
case "$*" in
  *playwright*) echo 1.57.0 ;;
  *) echo pnpm@9.15.0 ;;
esac
STUB

cat > "$TMP/bin/chown" <<'STUB'
#!/usr/bin/env bash
echo "chown $*" >> "$STUB_LOG"
STUB

chmod +x "$TMP"/bin/*
# Sandbox PATH: only pnpm and dirname, so docker is absent.
sed "1s|.*|#!$(command -v bash)|" "$TMP/bin/pnpm" > "$TMP/sandbox-bin/pnpm"; chmod +x "$TMP/sandbox-bin/pnpm"
ln -s "$(command -v dirname)" "$TMP/sandbox-bin/dirname"

export STUB_DIR="$TMP" STUB_LOG="$TMP/calls.log"
IDS="$(id -u):$(id -g)"
rc=0

run_docker() { # extra args go to the script; TASKPOD_TASK_ID unset so the docker branch runs
  : > "$STUB_LOG"; rc=0
  env -u TASKPOD_TASK_ID PATH="$TMP/bin:$PATH" /bin/sh "$SCRIPT" "$@" >"$TMP/out.txt" 2>&1 || rc=$?
}

run_sandbox() { # only the sandbox PATH (no docker); TASKPOD_TASK_ID set as in the Taskpod sandbox
  : > "$STUB_LOG"; rc=0
  env PATH="$TMP/sandbox-bin" TASKPOD_TASK_ID=sandbox /bin/sh "$SCRIPT" "$@" >"$TMP/out.txt" 2>&1 || rc=$?
}

# 1. docker branch: the container gets the host uid and gid
run_docker
check "passes the host uid and gid into the container" "$(grep -q -- "-e HOST_IDS=$IDS " "$STUB_LOG" && echo 0 || echo 1)"
check "passing run exits 0" "$([[ $rc -eq 0 ]] && echo 0 || echo 1)"

# 2. docker branch: ownership of the output dirs is restored to the host ids after a passing run
check "restores ownership of test-results and screenshots after a passing run" "$(grep -q "^chown -R $IDS test-results e2e/__screenshots__\$" "$STUB_LOG" && echo 0 || echo 1)"

# 3. docker branch: a failing test run keeps its exit status and still restores ownership
touch "$TMP/FAIL_TESTS"; run_docker; rm -f "$TMP/FAIL_TESTS"
check "failing test run exits with the test status" "$([[ $rc -eq 1 ]] && echo 0 || echo 1)"
check "a failing test run still restores ownership" "$(grep -q "^chown -R $IDS test-results e2e/__screenshots__\$" "$STUB_LOG" && echo 0 || echo 1)"

# 4. docker branch: extra args reach playwright
run_docker --update-snapshots
check "forwards extra args to playwright" "$(grep -q "^pnpm exec playwright test .*--update-snapshots" "$STUB_LOG" && echo 0 || echo 1)"

# 5. sandbox branch (TASKPOD_TASK_ID set, no docker): runs directly and never calls docker
check "sandbox PATH has no docker (test precondition)" "$(if env PATH="$TMP/sandbox-bin" sh -c 'command -v docker' >/dev/null 2>&1; then echo 1; else echo 0; fi)"
run_sandbox
check "sandbox branch installs chromium and runs playwright directly" "$(grep -q '^pnpm exec playwright install chromium$' "$STUB_LOG" && grep -q '^pnpm exec playwright test ' "$STUB_LOG" && echo 0 || echo 1)"
check "sandbox branch exits 0 when the tests pass" "$([[ $rc -eq 0 ]] && echo 0 || echo 1)"
check "sandbox branch never calls docker" "$(grep -q '^docker' "$STUB_LOG" && echo 1 || echo 0)"
touch "$TMP/FAIL_TESTS"; run_sandbox; rm -f "$TMP/FAIL_TESTS"
check "sandbox branch keeps a failing exit status" "$([[ $rc -eq 1 ]] && echo 0 || echo 1)"
run_sandbox --update-snapshots
check "sandbox branch forwards extra args to playwright" "$(grep -q '^pnpm exec playwright test .*--update-snapshots' "$STUB_LOG" && echo 0 || echo 1)"

if [[ "$FAILS" -eq 0 ]]; then echo "all passed"; else echo "$FAILS failed"; exit 1; fi
