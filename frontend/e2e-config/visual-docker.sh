#!/bin/sh
# Runs the visual Playwright projects inside the official Playwright image so screenshots are
# rendered identically on every machine and in CI. Extra args go to `playwright test`
# (pnpm e2e:visual:update passes --update-snapshots).
set -eu
cd "$(dirname "$0")/.."
# The Taskpod sandbox (sets TASKPOD_TASK_ID) has no Docker, but the same Ubuntu 24.04 libraries and
# fonts as the Playwright image: run directly there, with the browser of the installed version.
if [ -n "${TASKPOD_TASK_ID:-}" ] && ! command -v docker >/dev/null 2>&1; then
  pnpm exec playwright install chromium
  export E2E_VISUAL=1 E2E_PORT=5199
  exec pnpm exec playwright test --project=visual-phone --project=visual-desktop --workers=2 "$@"
fi
VERSION=$(node -p "require('@playwright/test/package.json').version")
IMAGE="mcr.microsoft.com/playwright:v${VERSION}-noble"
PNPM=$(node -p "require('./package.json').packageManager.split('@')[1]")
ROOT=$(pwd)
# Only frontend/ is mounted (no .env or .git in reach of install scripts); node_modules and the
# pnpm store stay in named volumes (the host's are for another OS). `--ipc=host` avoids Chromium running out of shared memory.
# The container runs as root (global pnpm install, named volumes), so files it writes into the
# mounted frontend/ would be root-owned on the host. The command therefore hands test-results and
# the screenshots back to the host uid:gid on exit, also when the tests fail, and keeps the exit status.
exec docker run --rm --ipc=host --platform linux/amd64 \
  -v "$ROOT":/work/frontend \
  -v rumbo-visual-node-modules:/work/frontend/node_modules \
  -v rumbo-visual-pnpm-store:/pnpm-store \
  -w /work/frontend \
  -e PNPM_VERSION="$PNPM" -e E2E_VISUAL=1 -e CI="${CI:-}" -e E2E_PORT=5199 \
  -e HOST_IDS="$(id -u):$(id -g)" \
  "$IMAGE" \
  sh -c 'status=0; { npm install -g --silent pnpm@"$PNPM_VERSION" && pnpm config set store-dir /pnpm-store >/dev/null && pnpm install --frozen-lockfile >/dev/null && pnpm exec playwright test --project=visual-phone --project=visual-desktop --workers=2 "$@"; } || status=$?; chown -R "$HOST_IDS" test-results e2e/__screenshots__ 2>/dev/null || echo "visual-docker: could not hand test-results back to the host user" >&2; exit $status' sh "$@"
