---
name: next-task-e2e
description: Add or extend Playwright e2e tests for the user-visible flow of a beads task and run them. Used by implementer sub-agents in /next-task; also usable on its own.
---

# next-task-e2e

**Applies when** the task changes something a user can see or do in the UI. Backend-only and tooling tasks report `e2e: n/a (<reason>)`.

**If the e2e setup doesn't exist yet** (no `frontend/playwright.config.ts`), report `e2e: n/a (no e2e setup)`. Never set up the framework as part of another task.

## Conventions

- **Tool:** Playwright with Chromium. Specs live in `frontend/e2e/`, one spec per feature flow: `<feature>.spec.ts`, e.g. `trips.spec.ts`.
- **Target:** the Vite frontend with `/api` mocked at the network level (`page.route`). Put shared fixtures and mock data in `frontend/e2e/fixtures/`. Import `test` and `expect` from `e2e/fixtures/api.ts` (see `api.spec.ts` for its behavior). Register API responses with `api.mock(method, path, { status, body })`, with the path without query string; an `/api` call without a mock fails the test. No real backend yet. Once full-stack e2e exists, this skill gets updated.
- **Scope:** test the user journey (open the page, act, see the result), including at least one error path. Leave edge cases to unit tests.
- **Selectors:** use roles, labels and text (`getByRole`, `getByLabel`). Use `data-testid` only when nothing semantic exists. Never use CSS or XPath structure.
- **No sleeps.** Rely on Playwright's auto-waiting and web-first assertions (`await expect(...)`).

- **Service worker / PWA specs** are named `pwa*.spec.ts`. They run in the separate Playwright project `pwa` against the production build served by `vite preview` (the config builds it automatically; the dev server has no service worker). All other specs run against the Vite dev server.

## Run

From `frontend/`:
- Focused: `pnpm e2e e2e/<feature>.spec.ts`
- Full (both projects): `pnpm e2e`
- Only dev-server specs: `pnpm e2e --project=chromium` (no build, no preview server)
- Only PWA specs: `pnpm e2e --project=pwa` or `pnpm e2e e2e/pwa-<name>.spec.ts` (builds, then `vite preview`)

The build + preview server starts only when the run can include a `pwa*.spec.ts` file (decided from the CLI arguments in `frontend/e2e-config/servers.ts`). `E2E_SKIP_BUILD=1` skips the `pnpm build` when `dist/` is already built.

The dev server port is derived from the checkout directory (`frontend/e2e-config/port.ts`, 20000-39999), so a Vite server of another checkout or worktree is never reused and parallel worktrees do not collide. `E2E_PORT=<port>` overrides it; no workaround is needed.

Report the spec files added or changed and the pass/fail counts.
