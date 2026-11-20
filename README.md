# Rumbo

**Find your course.**

Rumbo is a trip-planning app for road trippers, budget backpackers and city trips: map-based itineraries, booking import from confirmation emails, offline-ready on the road, multi-currency budgets with cost splitting, and AI itinerary drafts with feasibility checks. It is an installable PWA, built for specific niches rather than everyone.

Product scope and open decisions: [HANDOFF.md](HANDOFF.md). Architecture, stack and working rules: [CLAUDE.md](CLAUDE.md). Data model: [docs/DATA_MODEL.md](docs/DATA_MODEL.md). AI flow: [docs/AI_FLOW.md](docs/AI_FLOW.md). File map: [docs/CODE_MAP.md](docs/CODE_MAP.md).

## Development setup

Requirements: Docker, [uv](https://docs.astral.sh/uv/), Node.js with [pnpm](https://pnpm.io/).

1. **Configure the environment.** Copy the example and set a real `RUMBO_SECRET_KEY`:

   ```bash
   cp .env.example .env
   openssl rand -hex 32   # paste the output as RUMBO_SECRET_KEY in .env
   ```

   The root `.env` is shared by docker compose and the backend; there is no separate `backend/.env`. The database location is set with `DB_HOST` (default `localhost`), `DB_PORT`, `DB_USER`, `DB_PASSWORD` and `DB_NAME`; the backend builds its connection URL from them (an explicit `DATABASE_URL` overrides).

   Session and CSRF cookies are `Secure` by default (`RUMBO_COOKIE_SECURE=true`), so sign-in does not work over plain `http://localhost` unless `.env` sets `RUMBO_COOKIE_SECURE=false`. `.env.example` sets it to `false`, so copying the example is required for local http dev. Do not set it to `false` on a host served over https.

2. **Start the database and mail catcher** (PostgreSQL 16 + PostGIS, Mailpit):

   ```bash
   docker compose -f docker-compose.dev.yml up -d
   ```

3. **Backend** (from `backend/`):

   ```bash
   uv sync                                   # Install dependencies
   uv run alembic upgrade head               # Apply migrations to the dev database
   uv run fastapi dev src/rumbo/main.py      # Run dev server
   uv run python -m rumbo.worker             # Background jobs (optional in dev)
   ```

4. **Frontend** (from `frontend/`):

   ```bash
   pnpm install && pnpm dev                  # Install and run dev server
   ```

5. **Sign in.** Enter your email on the sign-in screen and open the magic link from Mailpit at http://localhost:8025. For quicker local testing set `RUMBO_DEV_LOGIN=true` (needs `RUMBO_COOKIE_SECURE=false`; refused otherwise) to get a "Sign in instantly (dev)" button that signs in any email without a link.

### Checks

Docker must be running for the backend tests (Testcontainers starts its own PostGIS).
The default image `postgis/postgis:16-3.5` is amd64-only; on arm64 set `DB_IMAGE` (dev database, in `.env`) and `RUMBO_TEST_POSTGIS_IMAGE` (tests) to a multi-arch PostGIS 16 image such as `imresamu/postgis:16-3.5-bookworm`.

```bash
# Backend (from backend/)
uv run pytest                             # Tests
uv run ruff check . && uv run mypy src    # Lint and type-check

# Frontend (from frontend/)
pnpm test                                 # Vitest
pnpm lint && pnpm build                   # Lint and production build
pnpm e2e                                  # Playwright (one-time: pnpm exec playwright install chromium)
pnpm e2e:visual                           # Screenshot tests against the committed baselines (Docker)
pnpm e2e:visual:update                    # Re-generate the baselines (Docker), after a deliberate UI change
```

### Screenshot (visual) tests

`frontend/e2e/visual.spec.ts` takes a screenshot of each main page at phone (390x844) and desktop
(1280x800) size, plus dark mode for login and the trip list. Baselines are in
`frontend/e2e/__screenshots__/<project>/` and are committed. They are rendered inside the official
Playwright Docker image (version taken from `@playwright/test`), so they are identical on macOS and
in CI (the container is linux/amd64, so it is slower on Apple Silicon); Docker must be running. The visual projects only exist when `E2E_VISUAL=1`, which only the Docker script sets, so `pnpm e2e` never runs them. When a visual test fails, look at the
diff under `frontend/test-results/`; if the change is intended, run `pnpm e2e:visual:update` and commit
the new PNGs. The map canvas is hidden, dates and animations are fixed.

## Repository layout

- `backend/`: Python + FastAPI API, feature packages under `backend/src/rumbo/`
- `frontend/`: React + Vite + TypeScript PWA, feature folders under `frontend/src/features/`
- `docs/`: data model, AI flow and code map
- `docker-compose.dev.yml`: local PostgreSQL 16 + PostGIS database

## Secrets

Never commit `.env`; it is git-ignored. Users' AI API keys , document vault files and booking attachments are encrypted with `RUMBO_SECRET_KEY`, so losing that key makes stored keys and uploaded files unreadable. Vault files and booking attachments live in `RUMBO_STORAGE_DIR` (default `backend/storage`, git-ignored; uploads up to `RUMBO_DOCUMENT_MAX_BYTES`, default 10 MB): back it up together with the database and the secret key.

## Behind a reverse proxy

Per-IP rate limits (magic-link requests, public share links) use the direct peer address. If Rumbo runs behind a reverse proxy, set `RUMBO_TRUSTED_PROXIES` to the proxy's IPs or CIDRs (comma-separated, e.g. `127.0.0.1,172.18.0.0/16`); `X-Forwarded-For` is then read only from those peers (rightmost untrusted hop). Leave it empty otherwise, or clients could forge their IP. Your proxy must set or append `X-Forwarded-For`. uvicorn and `fastapi run` also apply `--proxy-headers` with `--forwarded-allow-ips` (default `127.0.0.1` / `$FORWARDED_ALLOW_IPS`) and rewrite the peer address themselves: configure trust in one place only, either there or in `RUMBO_TRUSTED_PROXIES`, and never use `*` for `--forwarded-allow-ips`.

The public share page `/shared/<token>` is served by whatever serves the frontend, so your proxy's access logs must redact or drop the `/shared/<token>` and `/api/shared/<token>` path segments (the app already redacts its own uvicorn access log). Send `Referrer-Policy: no-referrer` on the frontend responses so the token does not leak in the `Referer` header to third-party assets or links (the app sets it on API responses).

## Email booking import

The worker polls one IMAP mailbox for forwarded booking mails. Set `IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASSWORD` and `IMAP_FOLDER` in `.env` (TLS only), and `IMAP_ADDRESS` to that mailbox's plain address; plus-addressing (`address+token@...`) must work on that mailbox. Each user forwards to their own plus-address, which the app shows only to users with an AI key, and extraction runs on that user's own key. Raw mails are stored encrypted in `RUMBO_STORAGE_DIR/inbound_mail` and deleted after `INBOUND_MAIL_RETENTION_DAYS` (default 30); the drafts stay. Use a dedicated import mailbox: `\Seen` mails older than `IMAP_CLEANUP_DAYS` (default 30) are deleted from it daily, which needs a server with UIDPLUS (UID EXPUNGE); otherwise the cleanup fails and logs an error. Back up that directory together with the database and the secret key.

## Push notifications

Rumbo keeps an in-app notification list for everyone; Web Push to devices is optional. Generate a VAPID key pair once (the one-liner is in `.env.example`, run it from `backend/`) and set `RUMBO_VAPID_PUBLIC_KEY`, `RUMBO_VAPID_PRIVATE_KEY` and `RUMBO_VAPID_SUBJECT` (a `mailto:` or `https:` contact) in `.env`. The worker sends pending notifications every 30 seconds, so it must be running. Without the keys the in-app list still works and the settings switch explains that push is not set up. Keep the key pair stable: a new pair invalidates every device subscription. Push works in installed PWAs, on iOS 16.4+ only after "Add to Home Screen".

## Live train status

Train bookings in Germany and Switzerland can show live delay, platform and cancellation and send alerts. Get free keys from the DB API Marketplace ("Timetables" API: `RUMBO_DB_CLIENT_ID`, `RUMBO_DB_API_KEY`) and from opentransportdata.swiss (`RUMBO_SWISS_API_KEY`) and set them in `.env`; each provider stays off without its keys. The worker polls train bookings that have a train number and start and end stations, from 48 hours before departure until arrival. Alerts go out as notifications (see Push notifications).

## Hotel search (optional Photon)

Hotel, hostel and campsite name search in the lodging picker uses an OpenStreetMap geocoder. Without configuration it uses the public Overpass API (`OVERPASS_URL`). For a self-hosted geocoder, start the optional Photon container with the `photon` profile:

```bash
# In .env: the country to index (default de), then the URL the backend uses
PHOTON_COUNTRY=de
PHOTON_URL=http://localhost:2322
docker compose -f docker-compose.dev.yml --profile photon up -d
```

The container is `rtuszik/photon-docker`, pinned to a version tag in `docker-compose.dev.yml`, and it imports a prebuilt index for one region (`PHOTON_COUNTRY`: a country code such as `de`, `dk` or `ch`). The first start downloads and unpacks that index, which can take hours and needs free disk space; the image documents the size of each region, and the full planet index is about 60 GB compressed, so keep it to the countries you travel in. The index lives in the `rumbo-photon-data` volume. To update it, stop the container and recreate the volume or rebuild the index as described in the image's documentation, then start it again; `PHOTON_TIMEOUT` (default 5 s) caps each search request. Photon stays off unless `PHOTON_URL` is set and the profile is started, so `docker compose up -d` is unchanged.

## Self-hosting: persistent storage

`RUMBO_STORAGE_DIR` is where uploaded files live: document vault files, booking attachments, journal photos and thumbnails, and raw inbound booking mail (`inbound_mail/`). Photo uploads are capped by `RUMBO_PHOTO_MAX_BYTES` (15 MB) and GPX track uploads by `RUMBO_GPX_MAX_BYTES` (2 MB). It defaults to `backend/storage` inside the checkout (git-ignored), which is fine for development but not for a deployment.

The API (backend) and the background worker both read and write this directory, so they must use the same persistent path. Mount one persistent volume (for example a named docker volume) at the same absolute path in both services and set `RUMBO_STORAGE_DIR` to that path in `.env`, e.g. `RUMBO_STORAGE_DIR=/var/lib/rumbo/storage`. If the two services point at different paths or the directory is not persistent, uploads are split between them or lost when containers are recreated, and the worker's mail purge cannot see what the API stored. The dev compose file only starts the database, Mailpit and the optional worker, and bind-mounts `./backend`; with the backend on the host, the default path is shared through that mount.

Back up the storage directory together with the database and `RUMBO_SECRET_KEY`, because the stored files are encrypted with that key.
