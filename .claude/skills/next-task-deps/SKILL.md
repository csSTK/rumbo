---
name: next-task-deps
description: Step 3 of /next-task. Installs backend and frontend dependencies and applies safe (non-major) updates as a separate, verified commit. Normally invoked by the next-task skill, not directly.
---

# next-task-deps

The goal is a working install with current patch and minor versions, without mixing dependency churn into feature commits or taking on breaking upgrades unannounced.

## Frontend (`frontend/`, only if it exists)

1. `pnpm install --frozen-lockfile` checks that the lockfile matches `package.json`.
   - If it fails, run `pnpm install` and include the lockfile in the update commit.
2. `pnpm update` updates within the semver ranges in `package.json`. Never use `--latest`.
3. `pnpm outdated` shows what's left: major versions not taken.

## Backend (`backend/`, only if it exists)

1. `uv sync --locked` checks that `uv.lock` matches `pyproject.toml`.
   - If it fails, run `uv sync` and include the lockfile in the update commit.
2. `uv lock --upgrade` updates within the ranges in `pyproject.toml` (dependencies are capped below the next major, e.g. `fastapi>=0.115,<1`). Then `uv sync`.
3. `uv tree --outdated --depth 1` shows what's left: major versions not taken.

## Verify and commit

- If anything changed, run the full checks once:
  - `pnpm lint && pnpm test && pnpm build` in `frontend/`
  - `uv run ruff check . && uv run mypy src && uv run pytest` in `backend/`
- If they pass, commit only the dependency files (`package.json`, `pnpm-lock.yaml`, `pyproject.toml`, `uv.lock`) as `Update dependencies (patch/minor)`.
- If they fail, revert the updates (`git checkout -- <files>`), keep the plain install, and mention it in the report.
- **Major updates** are listed in the report, never applied here. Offer to file a bead for them.
