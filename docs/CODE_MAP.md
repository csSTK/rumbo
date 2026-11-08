# Code Map

One line per file or folder: `path: what it is`.

## Backend (`backend/`)

- backend/pyproject.toml: uv project, dependencies (capped below next major), ruff, mypy strict and pytest config
- backend/.python-version: pins Python 3.13 for uv
- backend/src/rumbo/main.py: `create_app()` app factory, `/api` router with `GET /api/health`, module-level `app`
- backend/src/rumbo/config.py: pydantic-settings `Settings` (DATABASE_URL, RUMBO_SECRET_KEY) read from repo-root .env then optional backend/.env, cwd-independent and cached `get_settings()`
- backend/src/rumbo/common/errors.py: `{code, message}` error response shape and handlers for HTTP, validation and unhandled errors
- backend/tests/conftest.py: `client` fixture (httpx AsyncClient against the app)
- backend/tests/test_health.py: health endpoint test
- backend/tests/test_errors.py: error shape tests for unknown routes and wrong methods
- backend/tests/test_config.py: settings read from env vars
frontend/package.json: pnpm scripts (dev, build, lint, test) and dependencies
frontend/vite.config.ts: Vite + React plugin, /api dev proxy to backend :8000, Vitest config (jsdom)
frontend/tsconfig*.json: strict TypeScript project references (app, node)
frontend/index.html: Vite entry HTML
frontend/src/main.tsx: React entry, mounts App
frontend/src/app/App.tsx: QueryClientProvider + RouterProvider
frontend/src/app/router.tsx: TanStack Router code-based routes and root layout
frontend/src/app/index.css: global base styles
frontend/src/shared/api/apiFetch.ts: fetch wrapper for /api, ApiError with typed {code, message} shape
frontend/src/features/home/HomePage.tsx: start page (tagline and subline); styles in home.css
frontend/src/test/setup.ts: Vitest setup (jest-dom matchers, cleanup)

## Root and tooling

- docker-compose.dev.yml: dev PostgreSQL 16 + PostGIS service on `DB_*` vars (defaults rumbo/rumbo/5432), named volume `rumbo-pgdata`
- .env.example: documented env vars (DB_*, DATABASE_URL, RUMBO_SECRET_KEY, RUMBO_AI_ALLOW_PRIVATE_URLS); copy to .env, which is git-ignored
- .gitignore: ignores beads/Dolt files, `.env`, `.venv/`, `node_modules/`, `dist/`
- README.md: product tagline, dev setup steps matching CLAUDE.md commands, links to HANDOFF and docs
- backend/.gitignore: ignores venv and tool caches
