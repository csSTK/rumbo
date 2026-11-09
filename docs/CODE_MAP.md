# Code Map

One line per file or folder: `path: what it is`.

## Backend (`backend/`)

- backend/pyproject.toml: uv project, dependencies (capped below next major), ruff, mypy strict and pytest config
- backend/.python-version: pins Python 3.13 for uv
- backend/uv.lock: uv lockfile
- backend/src/rumbo/main.py: `create_app()` app factory, `/api` router with `GET /api/health` (database ok, or 503 degraded), module-level `app`; mounts the auth routers (`/api/auth/*`, `/api/me`)
- backend/src/rumbo/config.py: pydantic-settings `Settings` (DATABASE_URL, RUMBO_SECRET_KEY, SMTP_*) read from repo-root .env then optional backend/.env, cwd-independent and cached `get_settings()`
- backend/src/rumbo/common/errors.py: `{code, message}` error response shape and handlers for HTTP, validation and unhandled errors
- backend/src/rumbo/common/db.py: SQLAlchemy 2 async engine/sessionmaker, `get_session` dependency, `Base` (naming convention), `IdTimestampMixin` (UUID pk, created_at/updated_at) and `SyncMixin` (adds version, bumped on every ORM update, and deleted_at soft delete)
- backend/alembic.ini: Alembic config (script_location migrations; URL comes from DATABASE_URL via env.py)
- backend/migrations/env.py: async Alembic env, target metadata is `Base.metadata`
- backend/migrations/script.py.mako: revision file template
- backend/migrations/versions/: migrations; 0001 enables the postgis extension; 0002 creates users, magic_link_tokens, sessions; 0003 creates trips, trip_members, places (GIST on location), days, stops (partial unique positions among non-deleted rows)
- backend/src/rumbo/auth/models.py: User, MagicLinkToken (token_hash), Session (session_hash); tokens only stored as hashes
- backend/src/rumbo/auth/service.py: magic-link request (creates user, mails link, swallows mail errors), atomic single-use token consume, session create/delete, `update_settings`, `get_or_create_user`
- backend/src/rumbo/auth/router.py: `/api/auth/link` (always 202, silent per-email/IP rate limit), `/verify` (303 redirect, cookies), `/me`, `/logout`; `me_router` for `GET`/`PATCH /api/me` (own settings, CSRF on PATCH; mount under `/api` in main.py)
- backend/src/rumbo/auth/schemas.py: LinkRequest (validated, lowercased EmailStr), UserOut (incl. home_currency, locale, theme), SettingsUpdate (PATCH body: ISO 4217 code list, de/en, system/light/dark, display_name max 100, nulls and unknown fields rejected)
- backend/src/rumbo/common/auth.py: session/CSRF cookie names, `hash_token`, `current_session` (401, CSRF 403 on writes, sliding 30-day expiry), `current_user` dependency
- backend/src/rumbo/common/ratelimit.py: in-memory sliding-window `RateLimiter`
- backend/src/rumbo/common/crypto.py: `SecretCipher` (AES-GCM, HKDF key from RUMBO_SECRET_KEY, `v1:` versioned tokens, `SecretDecryptionError`), `key_hint`, cached `get_cipher()`
- backend/tests/auth/: model and migration tests; `test_api.py` + `conftest.py` cover the magic-link/session/CSRF API (fake mailer, HTTPS client); `test_settings.py` covers `/api/me` GET/PATCH, validation and own-settings isolation
- backend/src/rumbo/ai_settings/models.py: UserAiSettings (active_provider, null = AI off), UserAiProviderConfig (composite PK user_id+provider; `api_key_ciphertext` bytes + `api_key_hint`, status valid/invalid), AiUsage (tokens per feature); CHECK-constrained enums, cascade on user delete
- backend/migrations/versions/20261109_0004_ai_settings_tables.py: creates the three AI settings tables (revision 0004)
- backend/tests/ai_settings/: model constraint tests and migration up/down
- backend/src/rumbo/trips/models.py: Trip, TripMember (composite PK), Place (shared cache, `GeographyPoint` type = (lon, lat) tuple over geography(Point,4326)), Day, Stop; sync columns, CHECK-constrained enums
- backend/src/rumbo/trips/access.py: membership/role checks reused by all trip-scoped routes: `get_trip_access` and `require_trip_role(min_role)` dependency (non-member or deleted trip 404, role too low 403)
- backend/src/rumbo/trips/schemas.py: TripCreate (optional client id, date order, ISO currency), TripUpdate (PATCH, nulls rejected for title/style), TripOut (incl. caller's role), InviteRequest, RoleUpdate, MemberOut
- backend/src/rumbo/trips/service.py: trip CRUD via the ORM (version bump, soft delete), members: invite (get-or-create user + magic link), change role, remove/leave; last owner is protected (409)
- backend/src/rumbo/trips/router.py: `/api/trips` (list/create), `/{id}` (get/patch/delete), `/{id}/members` (list, invite) and `/{id}/members/{user_id}` (role, remove/leave)
- backend/src/rumbo/trips/itinerary_schemas.py: Day/Stop create (StopOut embeds `place`: PlaceBrief with name, lon/lat, country), PATCH (position, day_id move) and out schemas (DayOut nests StopOut)
- backend/src/rumbo/trips/itinerary_service.py: days and stops: add/insert/move/delete with contiguous positions (rows parked at +1_000_000 first to dodge the partial unique indexes), overnight stop validation, soft delete, trip row lock
- backend/src/rumbo/trips/itinerary_router.py: `/api/trips/{id}/days` (list/create), `/days/{day_id}` (patch/delete), `/days/{day_id}/stops` (create), `/stops/{stop_id}` (patch/move/delete)
- backend/src/rumbo/pois/: places feature (campsites/charging/tolls later; Place model lives in trips/models.py)
- backend/src/rumbo/pois/router.py: `GET /api/places/search?q&near=lon,lat` (signed-in only; 503 without MAPTILER_KEY, 502 on provider failure)
- backend/src/rumbo/pois/service.py: `upsert_places` (shared cache keyed by `external_ref`, revives soft-deleted rows, race-safe), `to_out`
- backend/src/rumbo/pois/schemas.py: `PlaceOut` (no external_ref), `parse_near`
- backend/src/rumbo/integrations/geocoding/: `Geocoder` protocol, `GeocodedPlace`, errors (base.py); `MapTilerGeocoder` + `get_geocoder` dependency (maptiler.py; timezone via tzfpy, key never logged/returned)
- backend/tests/pois/test_search_api.py: search endpoint tests with a fake geocoder (cache reuse, revive, auth, key secrecy); backend/tests/integrations/geocoding/test_maptiler.py: adapter tests with httpx.MockTransport
- backend/tests/trips/: model constraint tests (`test_models.py`), migration up/down (`test_migration.py`), trips/members API incl. roles and last-owner rule (`test_api.py`, `conftest.py` with multi-user `make_actor`), days/stops API and start-date shift (`test_itinerary.py`); backend/tests/pois/test_place.py: Place geography, GIST index, external_ref uniqueness
- backend/tests/conftest.py: session-scoped Testcontainers PostGIS (migrated with alembic), per-test rollback `db_session`, `client` fixture with session override (image overridable via RUMBO_TEST_POSTGIS_IMAGE)
- backend/tests/common/test_db.py: PostGIS available, mixin, rollback isolation tests
- backend/tests/common/test_crypto.py: crypto round trip, tamper, wrong key, malformed token and hint tests
- backend/tests/test_health.py: health endpoint tests (database ok, 503 when unreachable)
- backend/tests/test_errors.py: error shape tests for unknown routes and wrong methods
- backend/tests/test_config.py: settings read from env vars, SMTP defaults and validation
- backend/src/rumbo/integrations/email/smtp.py: `SmtpMailer` (aiosmtplib, none/starttls/tls, never logs credentials), `MailError`, `get_mailer()` from Settings
- backend/src/rumbo/integrations/email/templates.py: `render_magic_link(url, language)` plain-text + HTML, de/en (en fallback)
- backend/src/rumbo/integrations/llm/url_safety.py: SSRF-safe AI base URL check: `validate_base_url` (https only, IP literal forms, blocked ranges, all DNS answers checked, `RUMBO_AI_ALLOW_PRIVATE_URLS` via `Settings.ai_allow_private_urls`); `SafeAsyncTransport` re-validates per request and pins the resolved IP (Host/SNI kept); `create_safe_client` (no redirects)
- backend/tests/integrations/llm/test_url_safety.py: validator and transport tests with a fake resolver and httpx.MockTransport (no network)
- backend/tests/integrations/email/test_smtp.py: SmtpMailer against an in-process aiosmtpd server, no-credentials-in-logs, template tests
- backend/**/__init__.py: package markers (src/rumbo, common, tests)

## Frontend (`frontend/`)

- frontend/package.json: pnpm scripts (dev, build, lint, test, e2e, e2e:ui), pinned packageManager and dependencies
- frontend/.gitignore: ignores node_modules, dist, tsbuildinfo, Playwright output
- frontend/pnpm-lock.yaml: pnpm lockfile
- frontend/vite.config.ts: Vite + React plugin, VitePWA (prompt updates, precache, /api excluded from caching and nav fallback), /api dev proxy to backend :8000, Vitest config (jsdom)
- frontend/tsconfig*.json: strict TypeScript project references (app, node)
- frontend/index.html: Vite entry HTML
- frontend/pwa-manifest.ts: web app manifest (name, standalone, portrait, token-based theme/background colors, icons); pwa-manifest.test.ts checks it against tokens.css
- frontend/public/: placeholder PWA icons (icon-192/512, icon-maskable-512, apple-touch-icon), generated plain PNGs, not brand art
- frontend/playwright.config.ts: Playwright: project chromium (Vite dev server) and project pwa (pwa*.spec.ts, built app via vite preview on its own derived port)
- frontend/e2e-config/port.ts: e2ePort(): dev port from the checkout path (20000-39999), E2E_PORT override; port.test.ts is its Vitest test
- frontend/src/main.tsx: React entry, imports index.css, mounts App
- frontend/src/index.css: global stylesheet entry, imports shared/styles tokens and base
- frontend/src/app/App.tsx: QueryClientProvider + RouterProvider
- frontend/src/app/router.tsx: TanStack Router code-based routes (/ trip list, /trips/$tripId, /trips/$tripId/members and /settings guarded, /login) and root layout; createAppRouter(queryClient, history?)
- frontend/src/shared/styles/tokens.css: design tokens, Glass Coast (docs/DESIGN.md): color light/dark, type, space, radii, glass, shadow, motion
- frontend/src/shared/styles/base.css: element defaults (body bg/color from tokens), reduced-motion collapse
- frontend/src/shared/styles/fonts.css: self-hosted Plus Jakarta Sans 400-800 @font-face (latin woff2 from @fontsource, font-display swap, precached)
- frontend/src/shared/styles/tokens.test.ts: checks token names and values (light/dark), start page text contrast 4.5:1, font-face, and that feature/app CSS has no hardcoded values
- frontend/src/shared/api/apiFetch.ts: fetch wrapper for /api (adds X-CSRF-Token from the rumbo_csrf cookie on non-GET), ApiError with typed {code, message} shape; apiFetch.test.ts is its Vitest test
- frontend/src/shared/pwa/UpdatePrompt.tsx: glass toast offering Reload/Later when a new service worker is waiting; update-prompt.css, UpdatePrompt.test.tsx
- frontend/src/features/auth/api.ts: auth API calls (meQuery for GET /auth/me, requestLink, logout) and SessionUser type
- frontend/src/features/auth/guard.ts: router guards: requireSession (401 -> /login), redirectIfSignedIn; network failures let the offline app through
- frontend/src/features/auth/LoginPage.tsx: sign-in screen (email form, "Check your mail" state, expired/invalid link state); login.css, LoginPage.test.tsx
- frontend/src/features/auth/SignOutButton.tsx: sign-out pill (POST /auth/logout, clears session cache); sign-out.css, SignOutButton.test.tsx
- frontend/src/shared/api/queryClient.ts: shared QueryClient (used by App and the router guards)
- frontend/src/app/router.test.tsx: guard behavior (redirects, signed-in, offline) via createAppRouter with memory history
- frontend/e2e/auth.spec.ts: sign-in flow with mocked API: guard redirect, check-your-mail, verified user, expired link, request error, sign-out with CSRF header
- frontend/src/features/settings/SettingsPage.tsx: settings screen (name, home currency, language, system/light/dark theme applied immediately, disabled AI settings entry); settings.css, SettingsPage.test.tsx
- frontend/src/features/settings/api.ts: settingsQuery (GET /me) and updateSettings (PATCH /me)
- frontend/src/features/settings/theme.ts: applyTheme (data-theme on html, remembered in localStorage) and initTheme (called in main.tsx); theme.test.ts
- frontend/e2e/settings.spec.ts: settings theme switch and persistence, CSRF on PATCH, disabled AI entry
- frontend/src/features/home/HomePage.tsx: tagline and subline header of the trip list; HomePage.test.tsx is its Vitest test
- frontend/src/features/home/home.css: header styles (tokens only)
- frontend/src/features/trips/api.ts: Trip types, tripsQuery/tripQuery, createTrip (POST /trips with client UUID), label and date/budget formatters
- frontend/src/features/trips/TripListPage.tsx: trip list (glass cards, empty/error states, New trip button); trips.css; TripListPage.test.tsx covers list, create and open flows
- frontend/src/features/trips/CreateTripSheet.tsx: bottom sheet form (title, dates, travel style, vehicle, daily budget); create-trip-sheet.css
- frontend/src/features/trips/TripPage.tsx: /trips/$tripId: full-bleed lazy-loaded map with floating glass header (title, dates, style, budget, Members link) and the DaySheet; markers derive from the days query so edits show on the map; TripPage.test.tsx covers markers per day and the day view flows (add day/stop, reorder, remove, detail, viewer read-only)
- frontend/src/features/trips/day/: day view. GlassSheet.tsx (drag handle, peek/half/full snaps, spring release with velocity, reduced motion; sheet.css), GlassSheet.test.tsx (height reaches snaps, interrupt, reduced motion), sheetSnap.ts (snap heights, momentum projection, spring), DaySheet.tsx (day pills, stop list, add day), StopRow.tsx (time tile, pointer/keyboard reorder, remove), StopDetail.tsx (view/edit stop), AddStop.tsx (place search), useDayEdits.ts (mutations, optimistic reorder/remove), icons.tsx, day.css
- frontend/src/features/trips/members/: members screen at /trips/$tripId/members: api.ts (members query, invite, change role, remove/leave), MembersPage.tsx (owner: invite form, role pickers, remove; editor/viewer: read-only list and Leave trip), members.css; MembersPage.test.tsx covers owner and read-only flows
- frontend/e2e/members.spec.ts: owner invite and last-owner error, viewer read-only
- frontend/e2e/day-planning.spec.ts: plan a day with a stateful mocked API (add via search, reorder, detail, remove, map markers, sheet snaps)
- frontend/e2e/trips.spec.ts: create a trip, see it in the list, open it; trip map markers per selected day (tile host mocked)
- frontend/src/features/map/: MapLibre map; `mapStyle.ts` builds the Glass Coast style (OpenFreeMap keyless vector tiles, land/water/road from `--color-map-*` read at runtime), `TripMap.tsx` markers (destination in pop), fit bounds, restyle on theme change; map.css
- frontend/src/test/maplibre-mock.ts: MockMap/MockMarker for unit tests (jsdom has no WebGL)
- frontend/src/test/setup.ts: Vitest setup (jest-dom matchers, cleanup)
- frontend/e2e/fixtures/api.ts: test/expect with api.mock(method, path, {status, body}) and api.signedIn() (mocks /api/auth/me and an empty GET /api/trips); unmocked /api calls get 501 and fail the test
- frontend/e2e/api.spec.ts: proves mocked calls work and unmocked /api calls fail the test
- frontend/e2e/home.spec.ts: start page (tagline) smoke test (by role/text)
- frontend/e2e/fonts.spec.ts: asserts Plus Jakarta Sans loads with no request leaving the app origin; e2e/pwa-fonts.spec.ts: font works offline from precache
- frontend/e2e/pwa.spec.ts: installability (manifest, icons, SW), offline app shell, /api never cached; runs against the built app

## Root and tooling

- docker-compose.dev.yml: dev PostgreSQL 16 + PostGIS service on `DB_*` vars, image via `DB_IMAGE` (defaults rumbo/rumbo/5432), named volume `rumbo-pgdata`; Mailpit service (SMTP 1025, UI 8025)
- .env.example: documented env vars (DB_*, SMTP_*, MAILPIT_*, DATABASE_URL, RUMBO_SECRET_KEY, RUMBO_AI_ALLOW_PRIVATE_URLS); copy to .env, which is git-ignored
- .gitignore: ignores beads/Dolt files, `.env`, `.venv/`, `node_modules/`, `dist/`
- README.md: product tagline, dev setup steps matching CLAUDE.md commands, links to HANDOFF and docs
- backend/.gitignore: ignores venv and tool caches
- .github/workflows/ci.yml: CI on push/PR to dev; jobs `backend` (uv, ruff, mypy, pytest) and `frontend` (pnpm, lint, tsc, vitest, build, Playwright)
- .claude/skills/: project agent skills (apple-design, next-task-* pipeline)
- docs/CODE_MAP.md: this file
