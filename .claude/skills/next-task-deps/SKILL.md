---
name: next-task-deps
description: Step 3 of /next-task. Installs the dependencies of every area and applies safe (non-major) updates as a separate, verified commit. Normally invoked by the next-task skill, not directly.
---

# next-task-deps

The goal is a working install with current patch and minor versions, without mixing dependency churn into feature commits or taking on breaking upgrades unannounced.

## Areas

- `backend` (`backend`, only if it exists)
- `frontend` (`frontend`, only if it exists)

CLAUDE.md gives the project's dependency-update commands and what to leave alone; follow it.

For each area that exists, with the project's own package manager:

1. Install exactly what the lockfile says (frozen or locked mode where the tool has one).
   - If the lockfile is out of date, run a normal install and include the lockfile in the update commit.
2. Update within the version ranges the manifest already declares. Never use a "latest" or major-bumping flag.
3. List what is still outdated: major versions not taken.
   - Apply only patch and minor bumps of versions pinned directly in the project's manifests.
   - Leave versions managed by a framework parent or BOM alone. Bumping that itself, including a minor bump, is a separate decision.

## Verify and commit

- If anything changed, run the full checks once:
  - `backend`: `uv run ruff check . && uv run ruff format --check . && uv run mypy src && uv run python scripts/run_tests.py --all`
  - `frontend`: `pnpm lint && pnpm test && pnpm build`
- If they pass, commit only the dependency files (manifests and lockfiles) as `Update dependencies (patch/minor)`.
- If they fail, revert the updates (`git checkout -- <files>`), keep the plain install, and mention it in the report.
- **Major updates** and framework parent bumps are listed in the report, never applied here. Offer to file a bead for them.

## Check that the tools run

Before anything is planned or implemented, find out whether this machine can verify the work: a gate that cannot run stops the finished branch hours later.

- For each area the open children touch (from their descriptions), run its **Lint** command (`next-task-test`; without one, the version command of its test runner) once on the unchanged tree. Only whether it **runs** matters: findings in existing code don't stop the run, a crash or a missing tool does.
- Check what the area's **Full** command needs beyond that: a container runtime (`docker info`), a database, the browser of the e2e runner.
- A child whose description needs an outside host (an API, a download): one `curl -sSI -m 20 <url>`.

Something is missing: install it if the project's own setup or package manager provides it. Otherwise the children that need it are parked as blocked with what is missing (`next-task` step 6, dependents skipped) and the others go on. If that leaves no child, or the missing tool belongs to the full gate of every child, stop with `needs_env` and name exactly what to install or allow.
