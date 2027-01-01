# Rumbo

**Find your course.**

Rumbo is a trip-planning app for road trippers, budget backpackers and city trips: map-based itineraries, booking import from confirmation emails, offline-ready on the road, multi-currency budgets with cost splitting, and AI itinerary drafts with feasibility checks. It is an installable PWA, built for specific niches rather than everyone.

> **Not production-hardened:** this is a personal and portfolio project without an external security audit. Known security findings and how to report new ones: [SECURITY.md](SECURITY.md). Licensed under [MIT](LICENSE).

Product scope and open decisions: [HANDOFF.md](HANDOFF.md). Architecture, stack and working rules: [CLAUDE.md](CLAUDE.md). Data model: [docs/DATA_MODEL.md](docs/DATA_MODEL.md). AI flow: [docs/AI_FLOW.md](docs/AI_FLOW.md). File map: [docs/CODE_MAP.md](docs/CODE_MAP.md).

## Development setup

Requirements: Docker, [uv](https://docs.astral.sh/uv/), Node.js with [pnpm](https://pnpm.io/).

1. **Configure the environment.** Copy the example and set a real `RUMBO_SECRET_KEY`:

   ```bash
   cp .env.example .env
   openssl rand -hex 32   # paste the output as RUMBO_SECRET_KEY in .env
   ```

   The root `.env` is shared by docker compose and the backend; there is no separate `backend/.env`. The database location is set with `DB_HOST` (default `localhost`), `DB_PORT`, `DB_USER`, `DB_PASSWORD` and `DB_NAME`; the backend builds its connection URL from them (an explicit `DATABASE_URL` overrides).

   The interactive API docs (`/api/docs`, `/api/openapi.json`) are off by default; add `RUMBO_API_DOCS=true` to `.env` in development. The backend starts with a `RUMBO_SECRET_KEY` shorter than 32 characters but logs a warning; use a longer one for new installs.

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

5. **Sign in.** Enter your email on the sign-in screen and open the magic link from Mailpit at http://localhost:8025. For quicker local testing set `RUMBO_DEV_LOGIN=true` (needs `RUMBO_COOKIE_SECURE=false`; refused together with secure cookies) to get a "Sign in instantly (dev)" button that signs in any email without a link.

### Checks

Docker must be running for the backend tests (Testcontainers starts its own PostGIS).
The default image `postgis/postgis:16-3.5` is amd64-only; on arm64 set `DB_IMAGE` (dev database, in `.env`) and `RUMBO_TEST_POSTGIS_IMAGE` (tests) to a multi-arch PostGIS 16 image such as `imresamu/postgis:16-3.5-bookworm`.

```bash
# Backend (from backend/)
uv run pytest -n auto                     # Tests in parallel (pytest-xdist); plain `uv run pytest` runs serially
uv run ruff check . && uv run mypy src    # Lint and type-check

# Frontend (from frontend/)
pnpm test                                 # Vitest
pnpm lint && pnpm build                   # Lint and production build
pnpm e2e                                  # Playwright (one-time: pnpm exec playwright install chromium)
pnpm e2e:visual                           # Screenshot tests against the committed baselines (Docker; none needed in the Taskpod sandbox)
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

To regenerate the baselines on a branch without a local Docker setup, run the manual workflow
**Visual baselines** (`.github/workflows/visual-baselines.yml`, Actions tab, `workflow_dispatch`) with
the `branch` input. It runs `pnpm e2e:visual:update` in the same Playwright image as the `visual` job in
`tests.yml`, then commits only the changed PNGs under `frontend/e2e/__screenshots__/` to that branch
(nothing is committed when no baseline changed). It refuses `prd` and branches that do not exist. The
job that runs the branch's code has a read-only token and no git credentials; a separate job with
write access commits only the PNG files from the uploaded artifact, without force. The commit is pushed
with the workflow token, which does not start new workflow runs, so start the CI of that branch yourself
(or open a pull request) afterwards.

## Repository layout

- `backend/`: Python + FastAPI API, feature packages under `backend/src/rumbo/`
- `frontend/`: React + Vite + TypeScript PWA, feature folders under `frontend/src/features/`
- `docs/`: data model, AI flow and code map
- `docker-compose.dev.yml`: local PostgreSQL 16 + PostGIS database
- `docker-compose.prod.yml`: self-hosted production stack on the published images, see [Production deployment](#production-deployment)

## Secrets

Never commit `.env`; it is git-ignored. Users' AI API keys, calendar account credentials (OAuth tokens, CalDAV app passwords), document vault files and booking attachments are encrypted with `RUMBO_SECRET_KEY`, so losing that key makes stored keys and uploaded files unreadable. Vault files and booking attachments live in `RUMBO_STORAGE_DIR` (default `backend/storage`, git-ignored; uploads up to `RUMBO_DOCUMENT_MAX_BYTES`, default 10 MB): back it up together with the database and the secret key.

## Behind a reverse proxy

Per-IP rate limits (magic-link requests, public share links) use the direct peer address. If Rumbo runs behind a reverse proxy, set `RUMBO_TRUSTED_PROXIES` to the proxy's IPs or CIDRs (comma-separated, e.g. `127.0.0.1,172.18.0.0/16`); `X-Forwarded-For` is then read only from those peers (rightmost untrusted hop). Leave it empty otherwise, or clients could forge their IP. Your proxy must set or append `X-Forwarded-For`.

The production image runs uvicorn with `--no-proxy-headers`, so in a container the client-IP trust comes only from `RUMBO_TRUSTED_PROXIES`. The production compose file already sets it for its own two-hop chain (outer proxy, then the `web` container), see [Production deployment](#production-deployment). Outside the image (`fastapi dev` or `fastapi run` on the host), uvicorn's own `--proxy-headers` applies with `--forwarded-allow-ips` (default `127.0.0.1` / `$FORWARDED_ALLOW_IPS`) and rewrites the peer address itself. There configure trust in one place only, either there or in `RUMBO_TRUSTED_PROXIES`, and never use `*` for `--forwarded-allow-ips`.

The public share page `/shared/<token>` is served by whatever serves the frontend, so your proxy's access logs must redact or drop the `/shared/<token>`, `/api/shared/<token>` and `/api/calendar/<token>.ics` path segments (the app already redacts its own uvicorn access log). The calendar token is a bearer secret for a member's trip calendar. Send `Referrer-Policy: no-referrer` on the frontend responses so the token does not leak in the `Referer` header to third-party assets or links (the app sets it on API responses).

Never log `$request`, `$request_uri`, `$args` or `$http_referer`: older magic-link URLs (`/api/auth/verify?token=...`, still forwarded to the sign-in page) carry a bearer token in the query string too (current links keep it in the `#token=` fragment, which browsers never send), and a share page URL comes back in the `Referer` header. Log `$uri` or the redacted `$log_uri` only. nginx also writes the full request line into its error log when an upstream fails, so the share, calendar and magic-link URLs get their own location with `error_log ... crit`. For nginx, this is the redaction the `web` container uses:

```nginx
# http context
map $uri $log_uri {
    ~^/shared/                    /shared/[redacted];
    ~^/api/shared/.+/copy/?$      /api/shared/[redacted]/copy;
    ~^/api/shared/                /api/shared/[redacted];
    ~^/api/calendar/              /api/calendar/[redacted].ics;
    default                       $uri;
}

log_format rumbo_redacted '$remote_addr - [$time_local] "$request_method $log_uri $server_protocol" '
                          '$status $body_bytes_sent "$http_user_agent"';

server {
    # ... your TLS server for Rumbo ...
    access_log /var/log/nginx/rumbo.access.log rumbo_redacted;

    # Token routes: upstream error lines (which carry the request line) stay out of the error log.
    location ~ ^/api/(shared/|calendar/|auth/verify) {
        error_log /var/log/nginx/rumbo.error.log crit;
        proxy_pass http://127.0.0.1:8080;
        # ... the proxy headers and buffering from section 4 ...
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        # ... the proxy headers from section 4 ...
    }
}
```

## Email booking import

The worker polls one IMAP mailbox for forwarded booking mails. Set `IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASSWORD` and `IMAP_FOLDER` in `.env` (TLS only), and `IMAP_ADDRESS` to that mailbox's plain address; plus-addressing (`address+token@...`) must work on that mailbox. Each user forwards to their own plus-address, which the app shows only to users with an AI key, and extraction runs on that user's own key. Raw mails are stored encrypted in `RUMBO_STORAGE_DIR/inbound_mail` and deleted after `INBOUND_MAIL_RETENTION_DAYS` (default 30); the drafts stay. Use a dedicated import mailbox: `\Seen` mails older than `IMAP_CLEANUP_DAYS` (default 30) are deleted from it daily, which needs a server with UIDPLUS (UID EXPUNGE); otherwise the cleanup fails and logs an error. Back up that directory together with the database and the secret key.

Editors can also import one file from a trip's Bookings page ('Import from file'), without IMAP: Wallet passes (.pkpass) and calendar files (.ics) are read on the server without AI, PDFs and images (JPEG, PNG, WebP) need the user's AI key. The drafts appear on the same review screen; on save, the original file is attached to each booking. Uploading a file that is still waiting opens the waiting import, and a file whose bookings were already added is imported again only on request. Pending files are stored encrypted in the same `inbound_mail` directory, count toward the user's storage quota, are deleted once every booking is added or the file is ignored, and otherwise purged after `INBOUND_MAIL_RETENTION_DAYS`. Uploads use the per-user `RUMBO_UPLOAD_RATE_LIMIT` (own counter) and `RUMBO_DOCUMENT_MAX_BYTES`, like booking attachments.

Editors can import an itinerary from pasted text or one file (.txt, .md or a text PDF up to 4 MiB; scanned or password-protected PDFs are refused, there is no OCR) from the trip planner (`POST /api/trips/{id}/planner-runs/import`). It needs the user's AI key and has its own daily limit per user, `RUMBO_AI_LIMIT_IMPORT` (default 20; the other limits are `RUMBO_AI_LIMIT_DRAFTS`, `_EXTRACTIONS`, `_CHAT`, `_REFLOW`, `_HINTS`, `_FEASIBILITY_TEXT`; packing list suggestions have their own `RUMBO_AI_LIMIT_PACKING`, default 50, since migration 0082 they no longer count against `_HINTS`). The result is a draft proposal to review before anything is added to the trip.

## Push notifications

Rumbo keeps an in-app notification list for everyone; Web Push to devices is optional. Generate a VAPID key pair once (the one-liner is in `.env.example`, run it from `backend/`) and set `RUMBO_VAPID_PUBLIC_KEY`, `RUMBO_VAPID_PRIVATE_KEY` and `RUMBO_VAPID_SUBJECT` (a `mailto:` or `https:` contact) in `.env`. The worker sends pending notifications every 30 seconds, so it must be running. Without the keys the in-app list still works and the settings switch explains that push is not set up. Keep the key pair stable: a new pair invalidates every device subscription. Push works in installed PWAs, on iOS 16.4+ only after "Add to Home Screen". The Android and iOS apps receive the same notifications through FCM and APNs when their settings are set (see Native apps > Push notifications). Push subscriptions are only accepted for the known browser push services (FCM `fcm.googleapis.com`, Mozilla `*.push.services.mozilla.com`, Apple `*.push.apple.com`, Windows `*.notify.windows.com`; the list is `integrations/push/hosts.py`), so the server never POSTs to a host a user picked; subscriptions saved earlier for other hosts are dropped at the next delivery.

A browser subscription belongs to the login that turned it on: signing out, signing out everywhere or an expired login ends it, and the switch is off after the next sign-in. Upgrading to migration 0081 removes all existing browser subscriptions, because they were not tied to a login; everyone turns the switch on once more in Settings > Notifications. The native apps are not affected.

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

The container is `rtuszik/photon-docker`, pinned to a version tag in `docker-compose.dev.yml`, and it imports a prebuilt index for one region (`PHOTON_COUNTRY`: a code or name from the image's prebuilt-region list, e.g. `de`, `dk` or `at`). The list for the pinned tag (2.5.0) is under "Available Regions" in the `rtuszik/photon-docker` README, in the DB column; Switzerland is not on it, so the container cannot index `ch`. The compose file sets `IMPORT_MODE: db`. The first start downloads and unpacks that index, which can take hours and needs free disk space; the image documents the size of each region. The planet index is also a prebuilt db option, about 61 GB compressed as of mid-2026, so keep it to the countries you travel in. The index lives in the `rumbo-photon-data` volume. To update it, stop the container and recreate the volume or rebuild the index as described in the image's documentation, then start it again; `PHOTON_TIMEOUT` (default 5 s) caps each search request. Photon stays off unless `PHOTON_URL` is set and the profile is started, so `docker compose up -d` is unchanged.

## Public transport (optional Transitous)

City trips can plan public-transport legs through a MOTIS 2 API. It is off until you set `TRANSIT_CONTACT` to an email address or an http(s) URL where the operator can be reached; it is sent in the `User-Agent` (`Rumbo/<version> (<contact>)`). `TRANSIT_URL` defaults to the public Transitous instance (`https://api.transitous.org`), a community service for non-commercial open-source use and light load: check its terms before enabling, or point `TRANSIT_URL` at your own MOTIS. `TRANSIT_TIMEOUT` (default 10 s) caps each request, and `TRANSIT_SOURCES_URL` (default `https://transitous.org/sources`) is the data-source page for attribution. To keep the load light, plans are loaded only when a user asks for one, cached on the server per leg and 5-minute slot for 15 minutes, limited per user (`TRANSIT_RATE_LIMIT`, default 10 per minute) and capped for the whole instance (`TRANSIT_DAILY_LIMIT`, default 600 upstream requests per 24 h, below Transitous' 720 guidance). Without `TRANSIT_CONTACT` the app still offers the 'Take transit' Google Maps link on every city-trip leg.

## Calendar sync (optional Google Calendar and CalDAV)

Each user can connect one calendar account in Settings and turn on 'Sync to calendar' per trip: transport bookings, lodging check-in and check-out, timed stops and one all-day event per day appear in that calendar, and a moved timed stop event moves the stop back in Rumbo. Nothing is needed for CalDAV: any CalDAV server works with an app password. Google needs an OAuth client of your own (the instance does not share one). Without the Google settings the Google option is hidden and CalDAV still works.

**Google Calendar setup (once per instance):**

1. In the [Google Cloud Console](https://console.cloud.google.com) pick or create a project and enable the **Google Calendar API** (APIs & Services → Library).
2. Configure the **OAuth consent screen** and add the scopes `https://www.googleapis.com/auth/calendar.events` and `https://www.googleapis.com/auth/calendar.calendarlist.readonly`. While the app is in **Testing** mode only the test users you list can connect, and Google expires their refresh tokens after 7 days, so they reconnect weekly. Publishing the app beyond your test users is your decision as operator and needs Google's verification for these scopes.
3. Under Credentials create an **OAuth client ID** of type **Web application**. Under **Authorized redirect URIs** add exactly the value of `CALENDAR_OAUTH_REDIRECT_URL`, which must point at the backend callback of your public URL:

   ```
   https://rumbo.example.com/api/me/calendar-account/google/callback
   ```

   For local development use `http://localhost:5173/api/me/calendar-account/google/callback` (the Vite dev server forwards `/api`).
4. In `.env` set the three values and restart the API and the worker (both read them):

   ```bash
   GOOGLE_CALENDAR_CLIENT_ID=<client id>.apps.googleusercontent.com
   GOOGLE_CALENDAR_CLIENT_SECRET=<client secret>
   CALENDAR_OAUTH_REDIRECT_URL=https://rumbo.example.com/api/me/calendar-account/google/callback
   ```

   Google is offered only when all three are set. The redirect URL must match the Google console character for character, and it must be `https://` on any public instance (sign-in cookies are `Secure`).

The Google callback carries a one-time authorization code and a state value in its query string, so give it the same proxy treatment as the magic-link URLs (see [Behind a reverse proxy](#behind-a-reverse-proxy)).

**CalDAV (iCloud, Nextcloud, Fastmail and others):** create an app password in your provider's account security settings (iCloud calls them app-specific passwords, Nextcloud and Fastmail list them under security or integrations) and connect with the CalDAV server or calendar URL the provider documents, your username and that app password. Use an app password, never your main password. Rumbo checks the login by listing the account's calendars before it saves anything. The password is encrypted with `RUMBO_SECRET_KEY` like the AI keys; only the host appears in the app.

`CALENDAR_SYNC_ACCOUNT_RATE_LIMIT` (default 30) caps provider requests per minute for each connected account, shared by the push and the pull jobs. Both jobs run in the worker, so it must be running for sync to happen.

## Price levels data (refresh by hand)

The price level per country (World Bank indicator PA.NUS.PPPC.RF, CC BY 4.0) is bundled in the repository, so the app never fetches it at runtime. To refresh it, run this from `backend/` (it takes no arguments and needs internet access to the World Bank API):

```bash
cd backend
uv run python scripts/refresh_price_levels.py
```

The script reads one pinned WDI archive version (`SOURCE_VERSION` in the script, currently 202512; change it there first to move to a newer version), keeps real countries with their latest year, computes the quartile cut points and writes the same JSON to `backend/src/rumbo/planner/price_levels.json` and `frontend/src/shared/priceLevel/priceLevels.json`. It prints the number of countries written. It does not touch the database. Each run sets a new `generated` date, so the diff always shows that line. Review the diff and commit both files together: the two copies must stay byte-identical, and a frontend test checks it. The country basics table is a hand-edited bundled file and is not refreshed by this script.

## Native apps

The same web app also runs as an Android and an iOS app, built with [Capacitor](https://capacitorjs.com/). The native shell asks for your Rumbo server on the first start (`https://` only; plain `http` only for `localhost` and, on Android, `10.0.2.2`, and only in debug builds) and then runs the app from that server. Over the installed PWA the apps add:

- Magic links open in the app (universal links on iOS, app links on Android) and sign you in there. A link opened in another browser still shows the 6-digit code.
- Offline data survives the app being killed: the storage is requested as persistent (best effort, the OS may still evict it), and the service worker runs on the server origin.
- A background sync pushes queued offline changes about every 30 minutes, when the device is online and you are signed in, and only if the last completed sync is at least 30 minutes old. The OS schedules it. The sync uses `@transistorsoft/capacitor-background-fetch` (MIT) on the existing sync engine. It is not headless and stops when the app is swiped away or force-stopped, on both Android and iOS; it runs again after the next app start. iOS also throttles the wakes.
- Only the first-run screen of the bundled app can set the server: the shell accepts `RumboShell.setServer` only from the bundled origin, so a page served by a server (or a script injected into it) cannot repoint the app. Clearing it ('Change server' in Settings) only returns to the first-run screen. The server address, the push switch and the device token are kept by fixed-purpose shell methods; there is no generic key-value storage plugin. Known gap: Android has no build-time server domain allowlist (iOS has `RUMBO_IOS_SERVER_DOMAINS`).
- Settings has a native-only 'Change server' row. Changing it needs a connection: it syncs pending changes, signs out, wipes the local data and returns to the server screen. The app runs the web bundle of your server, so after updating the server past the version that removed Capacitor Preferences, rebuild and reinstall the app; an older one cannot change the server until then.
- App data and the sign-in are not backed up or transferred (Android auto-backup and device transfer are off). On a new phone you sign in again and download your offline data again.

Push notifications reach the apps too (FCM on Android, APNs on iOS) when the server and the build are set up for them; see Push notifications below.

Not in the apps: store publishing, silent background pushes (sync is unchanged), rich notifications, background GPS, and connecting Google Calendar (the apps have no return path for Google sign-in: connect Google from Rumbo in a browser at the same server address, and a connected account then works in the app; CalDAV can be connected in the app).

### Push notifications

The apps get the same notifications as the PWA (reminders, train delays, invites, polls, imports to review) with the same per-kind switches. The server sends them directly to FCM (Android) and APNs (iOS); no third-party push service is involved. Native push is optional. Without the server settings below the app keeps the in-app list only, and nothing breaks.

Server settings (in `.env`, see `.env.example`; each platform is on only when all its settings are set, a partial or malformed setting disables that platform with one warning in the log, and the api and the worker keep running):

- `FCM_SERVICE_ACCOUNT_JSON` (Android): the Firebase service-account JSON on one line, with `project_id`, `client_email` and `private_key`.
- `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8` and `APNS_BUNDLE_ID` (iOS): the token-based APNs key (the `.p8` PEM with its newlines written as `\n`), its key id, your Apple team id and the app's bundle id (the `RUMBO_APP_ID` of the iOS build).
- `APNS_ENVIRONMENT` (iOS): `production` (default) or `sandbox`. Use the value that matches how the iOS build is signed. A wrong value shows as APNs `BadDeviceToken`: those sends count as failed, the device token is kept, and a warning is logged.

Build settings, read at build time:

- Android: put the Firebase `google-services.json` in `frontend/android/app/` before you build. The file is git-ignored and never committed. The Google services plugin is applied only when the file exists and is not empty, so the APK builds without it, just without push. CI writes it from the optional repository secret `GOOGLE_SERVICES_JSON_BASE64` (the base64 of the file), read by `native.yml` and forwarded by `release.yml`.
- iOS: `App/App.entitlements` has no push entitlement. The push entitlement is in `App/AppPush.entitlements` (`aps-environment` from `RUMBO_IOS_APS_ENVIRONMENT`). A local build selects it with `CODE_SIGN_ENTITLEMENTS=App/AppPush.entitlements RUMBO_IOS_APS_ENVIRONMENT=development` (or `production`) and needs a provisioning profile with Push Notifications. `native.yml` selects it the same way only when the repository variable `RUMBO_IOS_APS_ENVIRONMENT` is set to `development` or `production`.

The app asks for permission when you turn on the device switch in Settings > Notifications and registers the device then; turning the switch off unregisters it. Web push subscriptions and native tokens are bound to the login session and removed on sign-out, 'sign out everywhere' and session expiry, on the 401 wipe and when the provider reports them as gone. Deep links open only same-app paths, so a tap opens the trip, day or booking the notification points at.

Manual checks: CI has no emulator or device, so run these by hand on an Android emulator (with a `google-services.json` build) and on an iOS device (with a signed build using `CODE_SIGN_ENTITLEMENTS` as above):

1. Install the build, sign in, turn on the device switch in Settings and allow notifications.
2. Trigger a reminder (for example a flight check-in, 24 hours before departure), a train-delay alert, and a trip invite sent from a second account.
3. Each one arrives as a system notification with the text in your language.
4. Tap it with the app in the background and again after a kill: the app opens the trip, day or booking it points at.
5. Turn that kind's switch off in Settings and trigger it again: no push arrives, and the in-app list still shows it.

Manual checks for files (the app cannot download blob URLs or print; one native `shareFile` method of the shell opens the system share sheet, see `frontend/src/shared/native/shareFile.ts`; not compiled in CI, run on an Android emulator and an iOS device):

1. Store a booking with a PDF ticket, switch on airplane mode and open the booking: 'Open ticket' shows the share/open sheet with the PDF, and a PDF viewer from the sheet displays it.
2. Do the same with a .pkpass ticket: 'Download' offers Wallet (iOS) or a file target (Android) and the pass can be saved.
3. In Documents, open a PDF and an image: no embedded PDF frame is shown, 'Open or share' opens the sheet for both.
4. In a trip, Export > GPX (whole trip), GPX (this day) and Add to calendar (.ics): each opens the sheet, and saving to Files or opening in a maps or calendar app works.
5. Open Story: there is a hint instead of 'Save as PDF'.
6. Share twice in a row: the second share works and the app's cache holds only the latest shared file.

### Build your own

You need Node.js 24 or newer for the native build (the Capacitor CLI 9 refuses older versions; the web app and its tests also run on Node 22.22.2+, which is what `engines.node` in `frontend/package.json` states, following jsdom's range `^22.22.2 || ^24.15 || >=26`), pnpm, JDK 21 and Android Studio for Android, and Xcode on a Mac for iOS. The projects are in `frontend/android/` and `frontend/ios/`, and `frontend/capacitor.config.ts` holds the Capacitor settings. The favicon, PWA icons, launcher icons and launch screens are all drawn from one vector logo mark (`MARK` in `scripts/nativeAssets.mjs`) with `node scripts/nativeAssets.mjs` (run it again after changing the mark; no extra dependency): Android adaptive icon with a monochrome layer, a Glass Coast light/dark launch background and bar colours, iOS app icon and a launch screen with a light/dark colour.

```bash
cd frontend
pnpm install
pnpm cap:sync        # pnpm build, then cap sync (copies dist/ into both native projects)
pnpm cap:android     # cap sync android, then opens Android Studio
pnpm cap:ios         # cap sync ios, then opens Xcode
```

A fresh checkout needs `pnpm cap:sync` (or `pnpm exec cap sync ios`) once before the iOS project is opened in Xcode: Capacitor generates `ios/App/CapApp-SPM/symlinks/capacitor-ios`, a symlink to `node_modules/@capacitor/ios` that `Package.swift` resolves. It is git-ignored and never committed, because a tracked symlink stops Portainer from cloning the repository (CI fails on any tracked symlink, `scripts/check-symlinks.sh`). Run `pnpm cap:sync` again after each frontend change. After a Capacitor core or plugin version change, run `pnpm exec cap sync ios` and commit the regenerated `ios/App/CapApp-SPM/Package.swift` (never edit it by hand): it names the pnpm folders of the installed versions, and a stale file leaves Xcode unable to resolve the packages. Build settings are read at build time:

- `RUMBO_APP_ID`: the application id (Android) and bundle id (iOS), default `app.rumbo.trips`. Android reads `-PRUMBO_APP_ID=...` or the environment variable; iOS reads the Xcode build setting. `capacitor.config.ts` reads it too.
- `RUMBO_APP_LINK_HOST`: the host of your Rumbo server for Android app links, for example `trips.example.org`. Android reads `-PRUMBO_APP_LINK_HOST=...` or the environment variable; the default `rumbo.invalid` never verifies, so magic links open in the browser.
- `RUMBO_IOS_SERVER_DOMAINS`: an iOS build setting, a comma-separated list of the server hosts the app may load (`*.trips.example.org` also covers subdomains). Empty, the default, means the iOS app accepts no server. `localhost` is always included, and the list holds at most 10 entries including `localhost`, because it is written to `WKAppBoundDomains` in the built `Info.plist`.
- `RUMBO_IOS_APPLINK_DOMAINS`: an iOS build setting, the single host for the Associated Domains entitlement (`applinks:`), default `rumbo.invalid`. That host must also be listed in `RUMBO_IOS_SERVER_DOMAINS`, otherwise the iOS app cannot use that server. Universal links need a signed build with the Associated Domains entitlement, installed on a device.
- `RUMBO_IOS_CODE_SIGN_STYLE`, `RUMBO_IOS_TEAM_ID` and `RUMBO_IOS_PROFILE_SPECIFIER`: iOS signing build settings (defaults `Automatic`, empty and empty). For a command-line device or archive build use `Manual` with your team and profile:

```bash
cd frontend
# iOS simulator build (unsigned): server access and the offline shell, but no universal links
xcodebuild build -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO \
  RUMBO_IOS_SERVER_DOMAINS=trips.example.org RUMBO_IOS_APPLINK_DOMAINS=trips.example.org

# Android, signed with the debug key, pointed at the server for magic links
cd frontend/android && RUMBO_APP_LINK_HOST=trips.example.org ./gradlew assembleDebug
```

The iOS build for magic links must be signed (see the signing settings above) and installed on a device: an unsigned simulator build does not carry the Associated Domains entitlement, so the app-link check cannot pass with it.

On the command line, pass `RUMBO_APP_ID` the same way as `RUMBO_APP_LINK_HOST` (`-PRUMBO_APP_ID=...` or the environment variable for Android, an `xcodebuild` setting for iOS). For a signed iOS build add `RUMBO_IOS_CODE_SIGN_STYLE=Manual RUMBO_IOS_TEAM_ID=TEAMID RUMBO_IOS_PROFILE_SPECIFIER="<profile name>"`.

**iOS limitation:** the iOS app can only use the server domains it was built with. The service worker and universal links run only on app-bound domains, so a different server needs a new build with a new `RUMBO_IOS_SERVER_DOMAINS`. Android accepts any `https` server chosen on the first-run screen.

**Web image side:** the app-link files are served by the `web` container from three variables in `.env` (see `.env.example`): `RUMBO_IOS_APP_IDS` (`TEAMID.bundle.id`), `RUMBO_ANDROID_PACKAGE` (the application id) and `RUMBO_ANDROID_CERT_SHA256` (the fingerprints of the certificate that signed the installed Android app). Each file is written only when its own variables are valid, and otherwise `/.well-known/apple-app-site-association` or `/.well-known/assetlinks.json` returns 404. Android verifies the links only if the fingerprint matches the key that signed the app; print it with `keytool -list -v -keystore <file> -alias <alias>`.

### CI builds

`.github/workflows/native.yml` runs as the `native` job of `release.yml`, after the full suite passed on a push to `prd`. It has no trigger of its own. It uploads two artifacts for 14 days:

- `rumbo-android-debug-apk`: `app-debug.apk`.
- `rumbo-ios-build`: a development-signed `.ipa` when the iOS signing secrets are set, otherwise `Rumbo-simulator.app.zip`, an unsigned simulator build.

Without the Android keystore secrets the APK carries the debug key. The workflow reads these repository variables: `RUMBO_APP_ID`, `RUMBO_APP_LINK_HOST`, `RUMBO_IOS_SERVER_DOMAINS`, `RUMBO_IOS_APPLINK_DOMAINS` and `RUMBO_IOS_APS_ENVIRONMENT` (optional: `development` or `production` adds push to the iOS build, see Push notifications). Signing material comes from these secrets: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `IOS_CERTIFICATE_P12_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROVISIONING_PROFILE_BASE64` and `IOS_TEAM_ID`. The iOS build is signed only when all four iOS secrets are set. The optional secret `GOOGLE_SERVICES_JSON_BASE64` (the base64 of the Firebase `google-services.json`) adds FCM push to the APK.

The debug APK is downloadable by anyone with read access to the repository. The Android keystore must therefore be a development or test key, never the Play Store upload or release key.

### Manual checks

CI does not run the apps: there is no emulator, device or Xcode there. Run these by hand on each platform before you rely on a build.

Magic-link login (on iOS, use a signed device build with `RUMBO_IOS_APPLINK_DOMAINS` set to your server host and that host also in `RUMBO_IOS_SERVER_DOMAINS`; the unsigned simulator build cannot pass this check):

1. Install the build and enter your server on the first-run screen.
2. Request a sign-in link in the app.
3. Tap the link in the mail app on the same device. The app opens and you are signed in.
4. Open the same link in a browser on another device. It shows the 6-digit code to type on the device that asked for the link.

Offline after a kill:

1. Sign in, open a trip, add an offline booking and a packing item, and mark a booking attachment available offline.
2. Swipe the app away, enable airplane mode and relaunch it.
3. The trip list, the trip, bookings, packing and the attachment open.

Background sync:

1. Sign in, make a change offline (for example a packing item), then reconnect without opening the app again.
2. Wait at least 30 minutes after the last completed sync, or use a fresh install with no completed sync yet. A forced run earlier does nothing by design, and it also does nothing while offline or signed out.
3. Android: find the app's job with `adb shell dumpsys jobscheduler` and run it with `adb shell cmd jobscheduler run -f <applicationId> <jobId>`.
4. iOS: enable Background App Refresh for the app and run it from Xcode, then choose Debug > Simulate Background Fetch.
5. The change reaches the server. Background sync stops when the app is swiped away or force-stopped, on both platforms, so open the app again before relying on it; iOS also throttles the wakes.

Calendar sync (Settings > Calendar sync) on an Android emulator and an iOS device:

1. With no account connected, the Google card explains that Google is connected from Rumbo in a browser and has no Connect Google button. The CalDAV form works.
2. Connect Google in a browser on the same server address, then open the app: the status and the calendar list show, and Disconnect works.

Out of scope: store publishing, silent background pushes, and background GPS tracking. Push has its own manual checks above.

## Production deployment

Self-hosting runs the published images with `docker-compose.prod.yml`: `migrate` (a one-shot `alembic upgrade head`), `api`, `worker` and `web` (nginx: the PWA plus the `/api` proxy). The database is your own PostgreSQL server by default; a bundled PostGIS `db` service exists behind the compose profile `db` for setups without one. Rumbo does not bundle a TLS proxy. You put your own in front of the `web` container.

You need a Linux server with Docker and the compose plugin, a domain name with HTTPS through your proxy, an SMTP account for the magic-link emails, and a PostgreSQL 16+ server with PostGIS (or use the bundled one, see below). The server only pulls images; nothing is built on it.

### 1. Images

`.github/workflows/release.yml` builds and publishes the images only on a push to `prd`, and only after the full test suite passed (dev pushes publish nothing). Both are linux/amd64:

- `ghcr.io/csstk/rumbo-backend`: api, worker and migrate (one image, the command differs)
- `ghcr.io/csstk/rumbo-web`: the PWA and nginx

Each release gets two tags: `latest`, which moves with every release, and the 7-character commit sha, which never changes. `RUMBO_VERSION` (default `latest`) selects the tag. For production pin it to a sha, so an update is a deliberate change:

```bash
# in .env
RUMBO_VERSION=3f9c2ab
```

If the packages are private, log in once first with a GitHub token that can read packages: `docker login ghcr.io -u <github-user>`.

#### Releasing

`scripts/release.sh` fast-forwards `prd` to the current `origin/dev`, and only when CI is green on that exact commit. A push to `prd` is what starts `release.yml`, so this script is how a release is made. A person runs it by hand. It is never run by CI, and agents never push `prd` or tags.

Prerequisites:

- `git` and the GitHub CLI `gh` are installed, and `gh auth login` has been run for an account that can push to the repository.
- The checkout's `origin` is the GitHub repository (`https://github.com/...` or `git@github.com:...`).
- The `ci.yml` run for the `dev` commit you want to release is finished and green (see the CI rule below).

Dry run, which pushes nothing:

```bash
scripts/release.sh
```

It fetches `origin`, runs every check, then prints the `origin/dev` commit and its subject, the range that would reach `prd`, the commits in that range, and the exact push command, and exits. The last lines look like this (`<sha>` is the commit):

```
+ git push --no-follow-tags origin <sha>:refs/heads/prd
dry run: nothing pushed; rerun with --push to release
```

Release:

```bash
scripts/release.sh --push
```

This runs the same push, then waits for the `release.yml` run of that commit to appear and watches it until it finishes. It exits non-zero if the run fails. `RELEASE_WAIT_SECONDS` (default 300) bounds the wait for the run to appear, and `RELEASE_POLL_SECONDS` (default 10, may be fractional) sets the pause between polls.

The CI rule: the newest `ci.yml` push run on the `origin/dev` commit must have succeeded, and no run on that commit may still be pending. A commit whose subject is `Merge pull request #N` is different, because `ci.yml` skips every job for it. For those the script checks the `ci.yml` `pull_request` run on the merge commit's second parent (the PR head) instead. If no run exists yet, the script refuses and you wait for CI to finish.

The push itself is fast-forward only and never forced: `prd` must already be an ancestor of `origin/dev`, and if `prd` has commits that `dev` lacks, the script refuses. If `prd` is already at `origin/dev`, there is nothing to release and it exits 0. The only push is `git push --no-follow-tags origin <sha>:refs/heads/prd`. No tags are pushed.

Running it from a checkout that is not connected to GitHub is refused: `origin` is not a GitHub URL, `gh` is not logged in, or `remote.origin.pushurl` or a `url.<x>.pushInsteadOf` or `url.<x>.insteadOf` rule would send the push somewhere else. This is the case in a beads worktree or an agent sandbox whose `origin` is a local bare repository. Run the release from a plain GitHub checkout instead:

```bash
git clone <your GitHub clone URL> rumbo && cd rumbo
gh auth login
scripts/release.sh
```

Set `RELEASE_REPO` to the checkout to operate on if you run the script from elsewhere; by default it is the checkout the script lives in.

### 2. Configure `.env`

```bash
cp .env.example .env
```

Copying the example keeps the development values active. Before going live, edit these in the root `.env`:

| Variable | Dev value from the example | Set to |
| --- | --- | --- |
| `RUMBO_COOKIE_SECURE` | `false` | `true` (sign-in needs HTTPS; the API and worker log a warning at startup with `false` while `PUBLIC_APP_URL` is `https://`) |
| `PUBLIC_APP_URL` | `http://localhost:5173` | `https://<your domain>` (magic links point here) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_TLS` | `localhost`, `1025` (Mailpit) | your mail server (`SMTP_TLS`: `none`, `starttls` or `tls`) |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` (or one `DATABASE_URL`) | `localhost`, `5432`, `rumbo`, `rumbo`, `rumbo` (the app has no default password: without `DB_PASSWORD` or `DATABASE_URL` it refuses to start) | your database server, see [Database](#database) (inside a container `localhost` is the container itself, so set `DB_HOST`) |
| `DB_SSLMODE` | unset | `require`, `verify-ca` or `verify-full` if the server speaks TLS |
| `RUMBO_SECRET_KEY` | empty | `openssl rand -base64 32` (or `-hex 32`); required, at least 32 characters (a shorter key still starts but logs a warning; changing a key in use makes data encrypted with it unreadable) |
| `RUMBO_API_DOCS` | unset (off) | keep off; `true` serves the interactive API docs at `/api/docs` and `/api/openapi.json` (turn it on in development only) |
| `RUMBO_DEV_LOGIN` | `false` | keep `false` (a warning is logged at startup unless `PUBLIC_APP_URL` is on `localhost` or `127.0.0.1`; refused together with `RUMBO_COOKIE_SECURE=true`) |
| `RUMBO_SIGNUP_ALLOWED_EMAILS` | empty (open signup) | on a public instance a comma list of emails and `@domain` entries that may create an account; existing users and pending trip invites always work. An account is created when the login link is used, not when it is requested; `RUMBO_MAGIC_LINK_HOURLY_LIMIT` (default 300) caps login mails per hour for the whole instance |
| `RUMBO_SESSION_MAX_DAYS` | unset (90) | days after which a session ends however often it is used; a person can end all their sessions with Settings > Sign out on all devices |
| `RUMBO_VAPID_*` | empty | only if you want Web Push: generate the key pair as described in `.env.example`, and keep it stable |
| `FCM_SERVICE_ACCOUNT_JSON`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8`, `APNS_BUNDLE_ID`, `APNS_ENVIRONMENT` | empty (`APNS_ENVIRONMENT` `production`) | only if the Capacitor apps should get native push: each platform needs all its settings, see Native apps > Push notifications |

Also set the optional API keys you want (`MAPTILER_KEY`, `ORS_KEY`, the train status keys). `ORS_URL` is the OpenRouteService base URL and defaults to the HeiGIT hosted service (`https://api.heigit.org/openrouteservice`); set it only for your own ORS instance. Also set the IMAP settings if you want booking import. The shared upstream quotas are protected by instance-wide daily caps (`GEOCODING_DAILY_LIMIT` 3000, `ROUTING_DAILY_LIMIT` 2000, `ROUTING_MATRIX_DAILY_LIMIT` 500, `POI_DAILY_LIMIT` 5000 requests per 24 h, in memory and per process, so a restart or the worker process starts a fresh window). The defaults match the free tiers; raise them for a paid plan or your own ORS/Overpass. Over a cap the app shows a clear message and the travel-time matrix falls back to straight-line distance.

#### Database

**External server (default).** Prerequisites on your PostgreSQL server (16 or newer):

- PostGIS is installed (the `postgis` package of your distribution or the server's extension list).
- A dedicated database and role, for example `CREATE ROLE rumbo LOGIN PASSWORD '...'; CREATE DATABASE rumbo OWNER rumbo;`.
- The first migration runs `CREATE EXTENSION IF NOT EXISTS postgis`. PostGIS is not a trusted extension, so unless the app role is a superuser, a superuser or admin must run `CREATE EXTENSION postgis;` once in the app database before the first start (`\c rumbo`, then `CREATE EXTENSION IF NOT EXISTS postgis;`). Managed services usually have their own way to enable it.
- The server accepts connections from the containers (`listen_addresses`, a `pg_hba.conf` line for the docker network, firewall).

Set `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` and `DB_NAME` in `.env`, or a single `DATABASE_URL=postgresql+asyncpg://user:pass@host:5432/name` (percent-encode special characters in the password; an empty `DATABASE_URL` means "use `DB_*`"). `migrate`, `api` and `worker` all use these values. If the database runs on the docker host itself, use `DB_HOST=host.docker.internal` (the compose file maps it to the host gateway); the server must listen on, and `pg_hba.conf` allow, the docker bridge address (typically `172.17.0.1` or the compose subnet `172.30.80.0/24`).

TLS to the server: set `DB_SSLMODE` to `require` (encrypt), `verify-ca` or `verify-full` (also check the certificate, and for `verify-full` the host name). Use `DB_SSLROOTCERT=<path inside the container>` for a private CA (mount the file into the containers yourself). With `DATABASE_URL` you can use `?ssl=require` instead. `DB_SSLMODE` is also honoured by the migrations and by the backup script. For backups, `verify-full` without `DB_SSLROOTCERT` uses the system CAs (libpq 16+), but `verify-ca` needs `DB_SSLROOTCERT` (a path inside the backup client container, so it must be mounted there too or use `verify-full`).

**Bundled PostGIS (alternative).** Without your own server, enable the `db` profile and point the app at it:

```bash
# in .env
DB_HOST=db
DB_PASSWORD=<a strong secret>   # applied when the database is first created; change it later inside PostgreSQL too
# start
docker compose -f docker-compose.prod.yml --profile db up -d
```

The bundled database needs `--profile db` and `DB_HOST=db`; without them the stack looks for an external server. With the profile, `migrate` waits until the database is healthy. Existing installs with the bundled database: add `DB_HOST=db` to `.env` and pass `--profile db` on every compose command you run yourself. `scripts/backup.sh` needs no flag: it uses bundled mode when the `db` service is running (or `BACKUP_DB_MODE=bundled`) and the external client otherwise. Use the same `--profile db` on every later `up`, `pull` or `stop` command, or the database container is left out.

#### Portainer (Git repository or Web editor)

The compose file passes every backend setting by `${VAR}` interpolation, so it also works as a Portainer stack where no `.env` file exists next to it:

- **Repository (Git) stack:** repository URL of your clone, reference `refs/heads/prd`, compose path `docker-compose.prod.yml`. Enter the variables from the table above (at least `RUMBO_SECRET_KEY`, `DB_HOST`, `DB_PASSWORD`, `PUBLIC_APP_URL`, `RUMBO_COOKIE_SECURE=true`, `SMTP_*`) under "Environment variables" in the Portainer UI. They feed the interpolation only; no env file is read from the clone.
- **No symlinks in the repository:** Portainer refuses to clone a repository that contains a symlink (`repository contains a symlink, which is not allowed for security reasons`) and then never updates the stack. Never commit one; CI and the release workflow run `scripts/check-symlinks.sh` and fail on any tracked symlink.
- **Web editor stack:** paste the file and enter the same variables in the Portainer UI. They feed the interpolation, so nothing extra is needed and `RUMBO_ENV_FILE` should not be set.
- Variables you leave unset arrive empty and the app uses its defaults. A new setting is only picked up when it is listed in the compose `environment`, which a test enforces.
- The bundled database needs the compose profile `db` (see [Start](#3-start)); otherwise point `DB_HOST` at your own PostgreSQL server.

**Choosing `RUMBO_SUBNET`:** the stack creates a network with the fixed subnet `172.30.80.0/24`. If compose fails with `Pool overlaps with other one on this address space`, another network already uses it. List the used subnets with `docker network inspect $(docker network ls -q) --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}'`, pick a free private range (for example `172.16.80.0/24`) and set `RUMBO_SUBNET` to it. `RUMBO_TRUSTED_PROXIES` follows `RUMBO_SUBNET` by default; if you set it explicitly, it must name the new subnet (see [Trusted proxies](#5-trusted-proxies)).

### 3. Start

```bash
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml ps
curl -s http://127.0.0.1:8080/api/health
```

Without `--profile db` only `migrate`, `api`, `worker` and `web` start; they use the database from `.env`. `migrate` runs the database migrations and exits; `api` and `worker` start only after it succeeded. The `web` container is published on `127.0.0.1:8080` (`RUMBO_HTTP_BIND`, `RUMBO_HTTP_PORT`). Keep the bind on `127.0.0.1` unless you know what you are doing: `web` serves plain HTTP and must not be reachable from the internet without your TLS proxy in front of it.

### 4. TLS proxy in front

Your proxy terminates HTTPS and forwards to `127.0.0.1:8080`. It must set `X-Forwarded-For` to the client address and `X-Forwarded-Proto` to the scheme. Overwrite `X-Forwarded-For` with the address it sees; do not pass a client-supplied value through unchanged.

**Security headers and HSTS.** The `web` image sends `X-Content-Type-Options`, `Referrer-Policy` (`strict-origin-when-cross-origin`, but `no-referrer` on `/shared/<token>` pages so the share token never travels in a Referer; the share page also sets a `no-referrer` meta tag and its `/api` calls send no referrer), `X-Frame-Options: DENY` and a Content-Security-Policy (own scripts only, `frame-ancestors 'none'`, `object-src 'none'`, the OpenFreeMap tile host for the map) on every response it serves (`frontend/nginx/security-headers.conf`, one place for all locations). The web container only speaks http, so **HSTS is your TLS proxy's job**: add `Strict-Transport-Security: max-age=31536000` on the HTTPS server (nginx: `add_header Strict-Transport-Security "max-age=31536000" always;`; Caddy: `header Strict-Transport-Security "max-age=31536000"`). Add `includeSubDomains` or `preload` only if every subdomain is HTTPS-only. If you serve the app under another tile host or add an external service to the frontend, extend the `connect-src` / `img-src` of that file.

Apply the log rules from [Behind a reverse proxy](#behind-a-reverse-proxy) to either proxy: share, calendar and magic-link URLs carry tokens (for nginx: the redacting `access_log` and the token-route location with `error_log ... crit` shown there).

Chat replies and AI drafts are streamed (server-sent events) and can be silent for a while, so your proxy must not buffer `/api` responses (nginx: `proxy_buffering off`) and needs an idle/read timeout of at least 330 s (nginx: `proxy_read_timeout 330s`), matching the `web` container's own `/api` proxy. The chat stream sends a `: ping` comment line every 15 s while the model works, so a proxy that closes idle connections sooner (or cuts HTTP/3 streams) drops the reply; the turn then ends on the server and the chat can be resent.

Caddy:

```caddy
rumbo.example.com {
	reverse_proxy 127.0.0.1:8080 {
		header_up X-Forwarded-For {remote_host}
		header_up X-Forwarded-Proto {scheme}
	}
}
```

nginx:

```nginx
server {
    listen 443 ssl;
    server_name rumbo.example.com;
    # ssl_certificate and ssl_certificate_key, as usual

    client_max_body_size 20m;   # photos up to 15 MB, documents 10 MB, plus multipart overhead

    location /api/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        # Chat streaming (server-sent events) and slow AI drafts: no buffering, long timeouts.
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 330s;
        proxy_send_timeout 330s;
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Keep the access-log and `Referrer-Policy` rules from [Behind a reverse proxy](#behind-a-reverse-proxy) in mind for the share, calendar and magic-link URLs. Because the cookies are `Secure`, sign-in only works through HTTPS.

### 5. Trusted proxies

The chain is outer proxy, then `web` (nginx), then `api`. The `api` container sees `web` as its peer, and a proxy on the same host reaches `web` from the compose network's gateway. The compose file therefore gives the API `RUMBO_TRUSTED_PROXIES` from `.env` or, when that is unset, `RUMBO_SUBNET` (default `172.30.80.0/24`, the whole compose network). Leave `RUMBO_TRUSTED_PROXIES` unset in `.env` for this setup.

Only if the outer proxy runs on another machine, add its IP to the list in `.env`, so that the rate limits see the real client:

```bash
RUMBO_TRUSTED_PROXIES=172.30.80.0/24,203.0.113.7
```

This value is read by compose through interpolation (project `.env`, shell environment or the Portainer variables), not from a custom `RUMBO_ENV_FILE`. If the compose network collides with another network on the host, change `RUMBO_SUBNET` (see [Portainer](#portainer-git-repository-or-web-editor)); an explicit `RUMBO_TRUSTED_PROXIES` must then name the new subnet.

### 6. Update

Take a [backup](#backups) first, then:

```bash
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
```

`migrate` runs again before `api` and `worker` restart on the new images. To update deliberately, set `RUMBO_VERSION` in `.env` to the new sha first. Migrations are not reversed when you go back to an older image; to undo a schema change, restore a backup.

### Backups

`scripts/backup.sh` backs up the running stack into `<BACKUP_DIR>/<UTC timestamp>/`: `db.dump` (`pg_dump` in custom format) and `storage.tar.gz` (the storage volume). Run it on the host from the checkout, with the stack up and the `api` container created once. With the bundled db it dumps inside the db container; with an external database it runs `pg_dump` in a throwaway client container (`pgdump`, profile `backup`) on the compose network, with only the database variables of your `.env` (`DB_*`, `DATABASE_URL`, `DB_SSLMODE`, `DB_SSLROOTCERT`) passed as container environment, mapped by `scripts/pgdump.sh` the way the app reads them (never on a command line or in the output; with a custom `RUMBO_ENV_FILE` also set `COMPOSE_ENV_FILES` as below). The mode is detected from whether the `db` service is running.

```bash
scripts/backup.sh
```

Options (environment variables):

- `BACKUP_DIR`: target directory (default `<repo>/backups`, git-ignored)
- `PG_CLIENT_IMAGE`: image providing `pg_dump` for an external database (default `postgis/postgis:16-3.5`). Its `pg_dump` major version must be at least the server's: for a PostgreSQL 17 server set `PG_CLIENT_IMAGE=postgis/postgis:17-3.5` (in `.env`); `pg_dump` refuses an older client
- `BACKUP_DB_MODE`: `bundled` or `external` to override the detection
- `BACKUP_KEEP_DAYS`: delete complete backups older than this (default 14; the newest is always kept)
- `COMPOSE_PROJECT_NAME`: set it if the compose project is not named after the checkout directory
- `RUMBO_ENV_FILE` and `COMPOSE_ENV_FILES`: for a custom env file, set both (the first is read by the compose file, the second by `docker compose --env-file`)

**Upgrade note for a custom env file:** the compose `environment:` block now passes every setting by interpolation and overrides `env_file:`. A custom `RUMBO_ENV_FILE` therefore only works if the same file is also the interpolation source: set `COMPOSE_ENV_FILES` to it (or pass `docker compose --env-file <file>`) for **every** compose command (`up`, `pull`, `config`, backups), not only for backups. Otherwise each value that is only in that file arrives empty: `DB_*`, `SMTP_*`, `PUBLIC_APP_URL` and your limits fall back to the defaults, and `RUMBO_SECRET_KEY` makes compose fail. The default root `.env` needs nothing.

Backup files are mode 600 and directories 700. The dump and the storage archive are taken one after the other, not from one snapshot, so a photo or mail written in between can leave a file without a record or a record without its file.

The backup does **not** contain `.env` or `RUMBO_SECRET_KEY`. Store the key and your `.env` somewhere else, safely. Without the key, the encrypted AI keys, documents, attachments and mail cannot be decrypted. Copy the backup directory off the server too. A cron example (as the user that runs docker, from the checkout):

```cron
30 3 * * * cd /opt/rumbo && BACKUP_DIR=/srv/rumbo-backups scripts/backup.sh >> /var/log/rumbo-backup.log 2>&1
45 3 * * * rsync -a /srv/rumbo-backups/ backup-host:/srv/rumbo-backups/
```

### Restore (destructive)

A restore replaces the database and adds the uploaded files back. It is not scripted. Use the same `RUMBO_SECRET_KEY` as the backup was made with, and a fresh or emptied database and volume. Replace `<stamp>` with the backup directory name:

```bash
cd /opt/rumbo
# 1. Stop everything that writes.
docker compose -f docker-compose.prod.yml stop api worker web

# 2. Recreate an empty database.
#    Bundled db: start it (on a fresh host this also creates the empty rumbo-pgdata volume):
docker compose -f docker-compose.prod.yml --profile db up -d --wait db
docker compose -f docker-compose.prod.yml exec -T db sh -c \
  'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
#    External server: with your admin tools drop and recreate the database (and role/extension as
#    in the prerequisites above), e.g. psql -h <host> -U <admin> -c 'DROP DATABASE rumbo' -c
#    'CREATE DATABASE rumbo OWNER rumbo', then \c rumbo and CREATE EXTENSION IF NOT EXISTS postgis.

# 3. Restore the dump. pg_restore may print possible errors about already existing PostGIS objects
#    (safe to ignore); look into anything else before you continue.
#    Bundled db:
docker compose -f docker-compose.prod.yml exec -T db sh -c \
  'pg_restore --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < backups/<stamp>/db.dump
#    External server: run pg_restore with a client of at least the server's version, e.g. from your
#    workstation or the same client image (enter the password at the prompt or via ~/.pgpass):
#    pg_restore --no-owner -h <host> -U rumbo -d rumbo < backups/<stamp>/db.dump

# 4. Put the storage archive into the volume. Create the stack's volumes first (no containers are
#    started), so compose creates rumbo-storage itself; then find the name with:
#    docker volume ls | grep rumbo-storage
docker compose -f docker-compose.prod.yml up --no-start
docker run --rm --user root \
  -v <project>_rumbo-storage:/var/lib/rumbo/storage \
  -v "$PWD/backups/<stamp>:/backup:ro" \
  --entrypoint sh ghcr.io/csstk/rumbo-backend:<RUMBO_VERSION> \
  -c 'tar xzf /backup/storage.tar.gz -C /var/lib/rumbo/storage && chown -R 10001:10001 /var/lib/rumbo/storage'

# 5. Start the stack with the same .env (add --profile db for the bundled database). migrate
#    upgrades the restored database if needed.
docker compose -f docker-compose.prod.yml up -d
```

Step 4 extracts over whatever is in the volume: files with the same names are overwritten and other files stay. For a clean restore, use an empty volume (a new host, or remove the old volume with `docker volume rm` first, which deletes its uploads). Then sign in and check a trip with a document or a photo.

## Self-hosting: persistent storage

`RUMBO_STORAGE_DIR` is where uploaded files live: document vault files, booking attachments, journal photos and thumbnails, and raw inbound booking mail (`inbound_mail/`). Photo uploads are capped by `RUMBO_PHOTO_MAX_BYTES` (15 MB) and 25 megapixels, and at most `RUMBO_IMAGE_CONCURRENCY` (default 2) images (journal photos and booking file imports together) are decoded at once per process (the API and the worker each have their own bound), and GPX track uploads by `RUMBO_GPX_MAX_BYTES` (2 MB). Each user may store up to `RUMBO_USER_STORAGE_QUOTA_MB` (default 1024 MB) across documents, booking attachments they uploaded and journal photos; an upload over it is refused with the error code `storage_quota_exceeded`, and deleting files frees space (files stored before the quota existed are not counted). Document and booking-attachment uploads are also limited to `RUMBO_UPLOAD_RATE_LIMIT` (default 30) per user per minute. It defaults to `backend/storage` inside the checkout (git-ignored), which is fine for development but not for a deployment.

The API (backend) and the background worker both read and write this directory, so they must use the same persistent path. `docker-compose.prod.yml` already does this: one named volume, `rumbo-storage`, is mounted at `/var/lib/rumbo/storage` in `api` and `worker`, and the backend image sets `RUMBO_STORAGE_DIR` to that path. The directory is owned by the image's non-root user (uid 10001). If you replace the named volume with a bind mount, `chown` the host directory to 10001, or the uploads fail. In a setup without the prod compose file, mount one persistent volume (for example a named docker volume) at the same absolute path in both services and set `RUMBO_STORAGE_DIR` to that path in `.env`, e.g. `RUMBO_STORAGE_DIR=/var/lib/rumbo/storage`. If the two services point at different paths or the directory is not persistent, uploads are split between them or lost when containers are recreated, and the worker's mail purge cannot see what the API stored. The dev compose file only starts the database, Mailpit and the optional worker, and bind-mounts `./backend`; with the backend on the host, the default path is shared through that mount.

Back up the storage directory together with the database and `RUMBO_SECRET_KEY`, because the stored files are encrypted with that key.
