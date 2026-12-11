# Rumbo

Trip-planning app for **road trippers**, **budget backpackers** and **city trips**: map-based itineraries, booking import from emails, offline mode, and AI itinerary drafts with feasibility checks. Inspired by stippl.io, but built for specific niches. Product scope and open decisions live in `HANDOFF.md`.

Current state: scaffold done (FastAPI + PostGIS backend, installable PWA frontend, CI); magic-link login (since 2026-12-06 bound to the requesting browser by an httpOnly nonce cookie: the link signs in that browser directly, any other browser shows a 6-digit code to type on the requesting device or 'Sign in on this device anyway'; HMAC-hashed code, 5 tries per link, 10 minutes, per-IP and instance limits; invite links and older links stay unbound; since 2026-12-09 both code screens survive a reload: the requesting browser keeps only a non-secret 15-minute 'code pending' flag in sessionStorage (cleared on sign-in, sign-out, a signed-in /login visit and an invalid-link landing), the other device keeps the shown code only in history.state and asks to re-open the link), sessions and user settings; trips core (trips, members, days, stops, place search, map and day view) and AI settings (encrypted per-user keys, three LLM adapters, SSRF-safe client, require_ai) and routing/feasibility (ORS legs with tolls, pure feasibility checks, route lines and warnings in the day view) and offline mode (sync API, local-first Dexie store with outbox and conflicts, corridor map tiles), the AI chat assistant (worker, chat sessions, trip tools, streaming tool loop with confirm-before-write, chat sheet; working indicator, SSE heartbeats, a dropped client cancels the turn, and the sheet recovers after a dropped stream or a busy turn via `turn_running`), AI itinerary drafts (planner runs, draft pipeline with one repair round, warning wording, draft UI), manual bookings (typed details, stop links, encrypted attachments available offline), group voting, budget (multi-currency expenses with ECB rates, splits, daily budget, balances and settle-up, offline-first), email booking import (IMAP polling, LLM extraction, review screen, 30-day purge) and file booking import (since 2026-12-04: one PDF, image, .pkpass or .ics from the Bookings page via `POST /api/inbox/files`; .pkpass/.ics parsed without AI, PDF/images through the extraction pipeline with an EXIF-free ImagePart; drafts on the same review screen, original attached to each saved booking; since 2026-12-08 the review screen says when it could not be attached (`original_missing`), the inline run has a 4-minute timeout so a lost import recovers within 6 minutes, and image decodes share `RUMBO_IMAGE_CONCURRENCY` with journal photos), the Today view (on-trip screen, auto-opens within trip dates), a security hardening pass (session-bound CSRF, pending invites, rate limits, trusted proxies, 401 wipe, upload and storage hardening) and test/CI hardening done; city trips as a third travel style with in-city planning (trip destination for all styles, one day per date, Explore nearby, walking legs, no driving/toll UI or checks; stored geocoder bboxes bias search and Explore to the city area and frame the map; several cities with nights at creation, backpacking trips several places with nights). Stays for all travel styles: ordered places with nights, days belong to a stay, nights stepper, stay-anchored search and Today, city-trip legs between stays are transfers, AI drafts and chat know stays; the chat assistant proposes the trip skeleton (stays with nights and day range, transport with estimated times, the new end date when days are appended) as one card before any day changes. German and English UI (react-i18next, catalogs per feature namespace, language from the user setting with an offline cache, server texts from codes + params, AI output in the user's language). Trip export: GPX (whole trip or one day) and .ics calendar, generated on the device from the local store, so it works offline and for viewers. Calendar subscriptions (since 2026-11-25): each trip member gets a private, read-only .ics URL per trip that follows later changes, with rotate and revoke, hashed tokens and no tokens in logs. The trip origin ('Start and end') appears in GPX and .ics downloads and, when the owner opts in per share link, on the public share page (copies keep it only with that opt-in). Web Push and in-app notifications (VAPID sender, notifications API, at-most-once push delivery job, custom service worker, settings switch per device and per-kind push switches per user (muted kinds stay in the in-app list), bell and notification list; producers: document expiry, closed poll, trip invite, booking import to review). Live train status for DE/CH (DB Timetables and opentransportdata.swiss adapters, polling job with impact check and alerts, read-only synced status, badges in bookings and Today). Shared packing list per trip (checklist items with optional category, quantity and assignee, checked by/when, manual order, Mine filter, copy items from another trip, AI 'Suggest items' review sheet and a chat assistant tool for packing items, offline-first via sync; viewers read only). Preset packing categories as stable keys (clothes, toiletries, health, documents, electronics, going_out, outdoor, camping, kitchen, kids, misc; shown in the UI language, chip picker in quick add, custom categories allowed, en/de labels normalized to keys). Personal items: adding in the Mine view assigns the item to me, a Private switch hides it from the other members (synced owner-only, never copied for or sent to AI for others; viewers may manage their own private items). 'Suggest items' asks who travels and the occasion and adds months, season by hemisphere, traveller count and holidays/events in the dates to the prompt; from Mine it suggests personal items added as private. Trip story: per-day journal notes (offline-first via sync, one note per author and day), photo uploads (EXIF stripped, resized to 2560 px plus 400 px thumbnails, encrypted, online only, thumbnails cached by the service worker), GPX track import per day (simplified, replaces the planned route in the story) and a printable story page laid out as a photobook (cover, per-day A4 sheets with automatic photo layouts; Save as PDF via the browser once maps and images have loaded). Per-person views for group trips: bookings carry optional travellers (trip members; none means everyone, email imports default to the importing user, member removal clears them), an Everyone / Mine toggle in Bookings and Today (remembered per trip, works offline) and a My summary on the budget page (paid, my share, balance, average per elapsed trip day vs. daily budget). Per-member day participation: members can be marked as not joining a day (synced day absences, editors/owners set anyone, viewers read only; offline-first with a stored member list), shown in the day view and Today, new expenses default their split to the day's participants, reflow, Fix this day and the chat assistant know who joins which day. Private planning notes: one note per member on the trip, a day or a stop, visible only to its author (sync filtered to the author, viewers write their own, offline-first; never shared, copied, exported or sent to AI). Lodgings: where travellers sleep (hotel, hostel, campsite) as a synced entity on consecutive days (`days.lodging_id`, several per stay, deleted with its last day), for all travel styles; lodging picker from the stay group, day view and the no-place-to-sleep warning (a lodging clears `no_overnight`), hotel name search via optional self-hosted Photon (`PHOTON_URL`) with Overpass fallback plus addresses, 'Add a stay' search limited to cities and areas for every travel style, lodging map markers, tonight's lodging with check-in/out in Today, optional link to an accommodation booking and 'Use as lodging' from a booking, AI drafts and the chat assistant propose lodgings (confirm first), trip copy, share page and .ics/GPX include them. Long-haul trips: an optional trip origin ('Start and end', `trips.origin_place_id`) for all travel styles (home pin, Start/Back rows, road trips with a vehicle route legs from and back to it via `route_legs.origin_end`), overnight flight/train/bus/ferry bookings cover the night (no no_overnight), days without a stay but with transport are travel days, transport rows with local times per place zone (+1) in the day view and Today, 'Add transport' sheet (offline-first booking), flights as geodesic arcs and other transport as dashed lines on the map, stop_outside_presence warning and day_overfull counting only time on the ground, AI drafts, Fix this day and the chat assistant treat booked transport and the origin as fixed. Public transport for city trips: a 'Take transit' Google Maps deep link on every city-trip leg (day view and Today) and, with `TRANSIT_CONTACT` set, on-demand transit plans from Transitous/MOTIS 2 (`TransitRouter` in `integrations/routing/`, `TRANSIT_URL` for another instance; server cache per leg and 5-minute slot, per-user limit and daily cap; per-leg time picker in the day view, 'Transit now' in Today; last plan per leg kept on the device for offline reading; Transitous sources and OSM attribution with every plan; never synced, exported, sent to AI or used by feasibility). Trip wishlist: a shared per-trip list of saved places (editors add, edit, reorder and remove; viewers read), filled from Google Takeout CSV/KML imports that are reviewed before saving, and turned into day stops on demand; never sent to AI, shared or exported, and copied by a share link only with the owner's per-link opt-in. Optimise order (since 2026-11-27): editors reorder one day's stops into the shortest route from the day view (client-side nearest neighbour plus 2-opt on straight-line distance, works offline without an AI key; timed stops keep their position; the start is the previous night's lodging, else the stay, else the trip origin), optionally refined online by an ORS travel-time matrix (`POST /trips/{id}/days/{day}/travel-matrix`, editor-only, ids only, per-user `ROUTING_MATRIX_RATE_LIMIT`, silent fallback to straight-line), with a before/after preview and Apply through the outbox. Camper road trips (since 2026-12-01): 'Overnight parking' (tourism=caravan_site, no longer under Campsite) and 'Dump station' chips in the POI search for both scopes, results with tri-state services parsed from OSM tags (water, grey/black dump, power, toilets, showers, fee, max stay, http(s) website), overnight parking added as a sleep stop or used as the night's lodging, and budget ideas of camper road trips list nearby overnight parking. Camper dimensions and road warnings (since 2026-12-02): optional camper height, width, length and weight on the trip (edit form for road trip + camper only, range-checked, synced, copied, never on the share page) are sent to ORS driving-hgv as restrictions (legs, drafts and reflow; not the Optimise order matrix), and a change recomputes the legs; driving legs store unpaved metres and a ferry flag (NULL = unknown, no backfill), shown as badges on a driving-leg row between road-trip stops and as `unpaved_road` (> 1 km) and `ferry_on_leg` warnings (en/de); city trips and walking legs get neither. Compact phone trip header (since 2026-12-05, replaces the collapse chevron of 2026-12-03): the phone header is one slim bar with a back chevron to All trips, the title and an overflow menu (Today, Edit, Share, Members, Packing, Wishlist, Story, Export, the offline-map control, Delete last with a confirm), so the map stays visible; desktop keeps its header and shorter menu. Sunrise and sunset (since 2026-12-04): a pure NOAA sun-times function in the backend (`planner/sun.py`) and the frontend (`shared/sun/sunTimes.ts`), both tested against one shared fixture (`backend/tests/planner/sun_reference.json`); a sun line per day in the day header and Today for all travel styles (stay place, else last stop, else trip destination, in its zone, offline; polar day/night texts; none without a start date) and a soft `driving_after_dark` warning when a timed driving leg arrives after sunset at its end stop (road and backpacking trips only, polar night warns, not a draft repair code; AI drafts and Fix this day are told about it). Public holidays (since 2026-12-04): nationwide holidays per trip day from keyless Nager.Date (`integrations/holidays/`, `HOLIDAYS_URL`, `HOLIDAYS_DAILY_CAP`), cached per (country, year) in the DB (`holidays/`; unsupported countries stored empty, a worker job refreshes every 30 days for current and upcoming trips); a day's country is its stay place, else its last stop (one shared resolver); `GET /trips/{id}/holidays` for all members fills missing years on demand and returns stored data on failure; a badge in the day view and Today (local name plus the English name per UI language, offline from the last result); `check_closed` evaluates OSM `PH` rules on the stored dates; drafts, reflow, Fix this day and packing suggestions get the stored holidays inside their untrusted blocks (DB only); regional/school holidays, the share page, exports and the chat assistant are out of scope. Day titles (since 2026-12-05): the open day's header shows `days.title` (else 'Day N') and editors rename it inline (`day/DayTitle.tsx`, local-first via the outbox, works offline; viewers read only), the stay list's day buttons show the title, and assistant renames appear after sync; DaySheet is composed from exported section components in `trips/day/sections/`, and the pure readiness module (`trips/plan/readiness.ts`, ReadinessLine, not mounted yet) counts nights with a place to sleep and covered transfers. Chat 2.0, first part (since 2026-12-05): assistant replies render as safe markdown (own React-only renderer, no HTML, links not clickable) with 'Day N'/'Tag N' and stop-name links that close the chat and open that day at half height (and the stop); final replies carry the places this turn's tools found and the text names (`assistant/places.py`, on the `done` event and messages), shown as place cards (category, distance from the day's anchor, opening hours) with fly-to and markers on the trip map through `assistant/mapChannel.ts`, 'Add to day'/'Add all' (`POST /api/chat-messages/{id}/add-place`, builds a pending add_stop proposal with a coded title, never writes) and 'Save to wishlist' (outbox, offline too); the empty chat offers starter prompts from the trip state and a removable context chip for the open day; the sheet shows a friendly tool status line, Stop, Copy, Retry, Clear chat (confirm) and Continue after `limit_reached`, and an open chat stays usable read-only when the device goes offline; `chat_messages.proposal_applied` (JSONB) records partial accept and the undo plan. Map-native assistant (chat 2.0, second part, decided 2026-12-05): proposals preview on the map with per-op checkboxes and partial accept, Undo through the outbox also offline (not for stay shrinks or skeleton proposals), context-aware starters and a context chip, a status card of what is missing when the chat opens, and the read tools get_weather and get_bookings. Planning-flow polish (since 2026-12-05): adding a stay offline fills the stay-less days first like the REST API (shared `stayFill.ts` rule), the lodging picker preselects all free nights of the stay with their dates, place search sends the user's language to the geocoder (since 2026-12-06 every geocoder lookup does: chat search_places, AI drafts and reflow, booking extraction with the importing user's locale, wishlist import and the accommodation address fallback; the place search query key holds the UI language, so a language switch refetches), ranks by importance (settlements first) and drops same-name results within 100 m, and stops added from search or the wishlist get their kind from the place category. Trip screen tidy-up (since 2026-12-05): the day sheet has a full-height detent below the compact header, search, Explore and POI result rows have one + and a ⋯ menu (shared `RowMenu`: Save to wishlist, Add to vote; added rows show as added), viewers see a 'View only' pill and no controls they cannot use (`canEditTrip`/`useCanEdit`), and people are named through one helper (`memberName.ts`: display name, else email local part, 'You' for me) in members, packing, journal, budget, bookings, day participants, Today and the wishlist. Bookings, budget and lodging together (since 2026-12-05): manual accommodation/campsite bookings pick a place with the accommodation search (anchored to the linked stop, the stay of the start day, the first stay, else the destination) so Use as lodging works; manual flight/train/bus/ferry bookings share the From/To fields of Add transport (`bookings/TransportPlaces.tsx`) and transport is titled 'IC 521 · Lisboa → Porto' in Bookings, detail and Today (`bookingTitle`); a booking with a price offers 'Add as expense' (offline via the outbox, one live expense per booking, split among its travellers, else the day's participants) and then 'In budget'; expense cards show 'Paid by', the expense sheet floats above the phone tab bar and an exact split shows what is left to assign and blocks saving until it is zero; accommodation expenses linked to a multi-night booking count per night (remainder on the first night) in the daily budget, Today and My summary. Pre-trip, votes and sharing (since 2026-12-05): before the start date Today shows a pre-trip overview under the countdown (packing progress incl. my items, documents expiring before or during the trip, nights without lodging from the readiness module, open balances; empty blocks hidden); creating a poll notifies every other member (`poll_started`, in-app plus push in the polls push group, server texts en/de, migration 0063); editors start a vote from the day's ⋯ menu, poll cards mark my vote and closed polls show the winner or a tie; the public share page groups days under their stays with nights and dates and collapses runs of empty days (payload adds only stays' place, nights and day dates). Ways back (since 2026-12-06): Settings, AI settings and Documents have their back link at the top; the AI chat has a leading back button with a visible destination label (Plan or Map on the phone, from the sheet detent; Trip on desktop) that restores the tab, day and detent, browser/Android back and Escape close it, and closing while a reply runs keeps it running (sheet hidden, no map preview); the expanded desktop day panel has one scroll container per column. Quick setup (since 2026-12-06): right after creating a trip (all travel styles, editors only) a focused 'Quick setup' / 'Orte & Nächte' sheet asks only which places and how many nights (stay search, '− N +' stepper, reorder and remove in the row menu with the keep/delete-days dialog, date range per place, 'X of Y nights placed' footer), written local-first through the stay writers so it works offline; reopened from the overflow menu, from 'Set up your route' when the trip has no stays and from a pill while some days have no stay; viewers see 'No route yet'. Travel search in chat (since 2026-12-06): a read-only `search_travel` chat tool for flights, trains, buses, ferries and accommodation (all roles); every search shows prefilled booking-site links built on the device (`assistant/travelLinks.ts`: Google Flights, Booking.com, Google Hotels, Trip.com, Rome2rio, Google Maps; no affiliate parameters), and with the per-user 'Web search in chat' switch (AI settings, default off, cost note) and a provider that supports it (Anthropic, Gemini, OpenAI's own endpoint) an isolated web search sub-call (`assistant/travel_search.py`, no Rumbo tools, schema-validated results whose https URLs must come from the provider citations, minimal trip context) adds result cards with estimated prices (`TravelCards.tsx`: a heading per search, whole-unit prices with their basis (total, per night, per person), one limit hint per reply); at most 2 billed provider searches per chat message, one per search_travel call so two places fit (`MAX_WEB_SEARCHES`, no daily cap, searches counted in `ai_usage.web_searches`), each tool result says `searches_left` and the prompt has the assistant count its stays, search the most urgent first and offer the rest in the next message; an optional `site` (a plain hostname, e.g. trip.com) limits the provider search to that domain (Anthropic and OpenAI filter, Gemini cannot and its result says `site_filter_applied` false), off-site results are dropped and the assistant never claims availability on a site its result did not come from; markdown links in replies show as their label text only; show and link only (never creates bookings, lodgings or proposals), Rumbo never fetches booking sites itself. Trip templates and Duplicate trip (since 2026-12-07): any member can duplicate a trip or save it as a private template (My templates, 'Start from a template' in Where to?), all through one snapshot-to-trip clone path shared with the share-link copy (`trips/snapshot.py`, `trips/clone.py`); the member profile copies camper dimensions, fuel settings and the wishlist, the public share profile keeps the share-link copy rules (origin only with `include_origin`, wishlist only with `include_wishlist`, camper dimensions yes, fuel settings no, no notes, no packing items), the server-owned `fuel_price_trip` is recomputed for the new trip, bookings, expenses, photos, members and private notes are never copied, and creating is online only while the template list is cached for offline reading. Low-emission zones (since 2026-12-07): OSM zones fetched through Overpass are cached per 1-degree cell in PostGIS, the `route_legs.low_emission_zones` snapshot (null = not checked) is stored when driving legs are computed or filled on demand and synced read-only, a `low_emission_zone` warning (driving legs of non-city trips, next to `unpaved_road`, `ferry_on_leg` and `driving_after_dark`) says a sticker may be required, a curated per-country sticker table with `as_of` feeds a 'Low-emission zones' section in the toll card, and the last result is kept offline in Dexie meta. On-trip reminders (since 2026-12-09): check-in 24 h before flight and train departures, time to leave 2 h before flights, 30 min before trains and buses and 1 h before ferries, and a lodging check-out reminder at 08:00 local time in the lodging place's zone on the day after its last night; recipients are the booking's travellers (none means every member; check-out goes to every member), idempotent through `reminder_ledger` (kind, subject, user, due instant), sent in-app and by push through a new `reminders` push group with its own switch (muted kinds stay in the in-app list); never synced and no AI. Overnight suggestions on long drives (since 2026-12-11): the `drive_time_exceeded` warning and the day's more menu of a road-trip day offer 'Split this drive' (editors; `POST /trips/{id}/days/{day}/overnight-suggestions` cuts the routed drive at the daily limit and lists nearby places to sleep per night, vehicle-aware and without AI), a preview sheet lets the user pick one place per night, and Apply splits the day through the outbox (`day/splitDrive.ts`: new days with shifted dates, sleep stops and lodgings, works offline, Undo while nothing else touched the rows). Group invite links (since 2026-12-10): owners create one 'join this trip' link per trip and role (editor or viewer) in Members, with expiry (1, 7, 14 or 30 days), max uses (1..100), hash-only tokens, rotate and revoke; `/join/<token>` previews the trip (no email shown) and joins after sign-in with the magic link, link joins are capped at 50 members, owners get a `member_joined` notification, email invites are unchanged and links do not bypass `RUMBO_SIGNUP_ALLOWED_EMAILS`. Production deployment: `docker-compose.prod.yml` (db, migrate, api, worker, web) on the GHCR images, behind the operator's own TLS proxy, with the backup script and restore steps in the README. Map uses keyless OpenFreeMap vector tiles with a custom style from the DESIGN.md map tokens. Per-file map: `docs/CODE_MAP.md`. Draft data model: `docs/DATA_MODEL.md`.

## Working Rules

- **Do not silently deviate from the decisions in this file or in `HANDOFF.md`.** If you want to change something, give your reasoning and ask first.
- **Do not guess open decisions** (listed in `HANDOFF.md`). Ask the user.
- YAGNI: build what the current bead asks for, without designing in a way that blocks the post-MVP ideas in `HANDOFF.md`.

## Database Access

- **Reading is allowed.** **Writing to a real database never happens without the user's explicit consent** (inserts/updates/deletes, DDL, migrations, restoring dumps, deleting volumes). Ask first, say what will be written where, and wait for a yes.
- Throwaway test databases and the beads tracker (`bd`) are exempt. Sub-agents never write to a database; they stop and report.
- Enforced by `.claude/hooks/db-write-guard.py` (PreToolUse on Bash).

## Frontend UI

- **Visual design is defined in `docs/DESIGN.md` (Glass Coast).** Read it before building UI.
- **All new or changed UI follows the `apple-design` skill** (`.claude/skills/apple-design/SKILL.md`). Use only design tokens once they exist; no hardcoded colors, sizes, radii or durations in feature styles.
- **All user-visible text goes through i18n** (`t()` with en and de catalogs in `frontend/src/locales/`, German in du-form per `docs/DESIGN.md`); dates, numbers and currency through the shared formatters. Each area has a `noHardcodedStrings` test.
- New UI libraries are added only when a bead calls for them.

## Code Map

Per-file map of the codebase: `docs/CODE_MAP.md` (create it with the first code). Keep it current: one line per file or folder, `path: what it is`, updated in the same change.

## Git Commits & Attribution

- **Never add Claude/AI attribution to git history.** No `Co-Authored-By: Claude ...` trailers, no "Generated with Claude Code" lines, no session links. Attribution is disabled in `.claude/settings.json`.
- Don't change `git config user.name` / `user.email`.

## Branches

- `dev`: default branch. All work (`/next-task*` branches, each in its own worktree `../rumbo-<id>`) branches from `origin/dev` and is pushed back to `dev` fast-forward. Never switch branches in a checkout another session or agent may be using.
- `prd`: release branch, only ever a fast-forward of `dev`. Agents never push `prd` or tags without the user asking.

## Model Policy

- **Planning and orchestration use Opus** (architecture and stack decisions, epics/tasks, acceptance criteria, dependencies via `text-to-task`; the `/next-task*` skills).
- **Implementation is done only by Sonnet or Haiku sub-agents** (`implementer-sonnet` / `implementer-haiku` in `.claude/agents/`), passing the bead ID. Opus does not write production code.
  - **Haiku**: small, well-specified, low-risk changes.
  - **Sonnet**: everything else; when unsure, use Sonnet.
- Before implementation, a task needs a bead with clear acceptance criteria. If it doesn't, plan it first.

## Tech Stack

Decided 2026-11-08. Mobile-first **installable PWA**, no native app.

| Area | Decision |
| --- | --- |
| Frontend | React + Vite + TypeScript, feature folders (`src/features/trips`, `src/features/bookings`, ...) |
| Routing / server state | TanStack Router + TanStack Query (no TanStack Start) |
| PWA | `vite-plugin-pwa` (Workbox): installable, offline app shell |
| Offline data | IndexedDB via Dexie |
| Map | MapLibre GL JS with OpenFreeMap / MapTiler tiles (cached for offline) |
| Routing / drive times | OpenRouteService (car and camper profiles) |
| Accommodation search | Photon (optional, self-hosted) with Overpass fallback |
| Backend | Python + FastAPI, managed with `uv` |
| Database | PostgreSQL 16 + PostGIS |
| ORM / migrations | SQLAlchemy 2 (async) + Alembic |
| AI | Bring-your-own-key, per user: Anthropic (default), OpenAI-compatible, Gemini; behind one `LlmClient` interface |
| Email | SMTP for sending (Mailpit in dev); IMAP polling for booking import -> LLM extraction |
| Background jobs | Separate worker process (APScheduler), same image |
| Auth | Server-side session cookie, magic-link login |
| API client | Generated TypeScript client from FastAPI's OpenAPI schema |
| Tests | pytest + Testcontainers (PostGIS), Vitest + Testing Library, Playwright |
| Lint / types | ruff + mypy (backend), oxlint + `tsc` (frontend) |
| Dev | Docker Compose: `docker-compose.dev.yml` for local dev; `docker-compose.prod.yml` runs the GHCR images (`rumbo-backend`, `rumbo-web`) built on push to `prd`; self-hosters configure via `.env` |

Known limitation: iOS PWAs may evict storage and have no background sync; background GPS tracking is out of scope (Capacitor wrapper is a later option).

## Build & Test

Backend, from `backend/`:

```bash
uv sync                                   # Install dependencies
uv run fastapi dev src/rumbo/main.py      # Run dev server
uv run pytest -n auto                     # Run all tests in parallel, one DB per worker (Docker must be running for Testcontainers); -n 0 runs serially (debugging)
uv run python scripts/run_tests.py        # Affected tests only, like CI on dev; --direct: changed packages only (focused run); --all: full suite (the local gate); runs pytest with `-n auto` unless the args after -- set `-n` (e.g. `-- -n 0` for serial); args after -- go to pytest
uv run ruff check . && uv run mypy src    # Lint and type-check
uv run alembic upgrade head               # Apply migrations (DB write, ask first)
```

Frontend, from `frontend/`:

```bash
pnpm install && pnpm dev     # Install and run dev server
pnpm test                    # Vitest
pnpm lint && pnpm build      # Lint and production build
pnpm e2e                     # Playwright (one-time: pnpm exec playwright install chromium)
```

## Pipeline (wavework)

The `/next-task*` skills, `text-to-task`, `watch-ci`, the implementer agents, `.claude/scripts/` and `.claude/wavework/` are rendered by [wavework](https://github.com/csSTK/wavework) from `.claude/wavework.json` and tracked in `.claude/wavework.lock.json`. Change the config and run `npx wavework@<version> update`, don't hand-edit rendered files (see `.wavework-new` handling in the wavework README). The skills defer to the conventions below.

- **HANDOFF.md:** open decisions and the build order live there; `text-to-task` and `next-task-plan` respect both. `next-task-finish` ticks the decisions a run settled and removes items that are now fully covered.
- **Users and roles** for goals in `text-to-task`: road tripper, backpacker, city tripper, trip owner or collaborator.

### Testing conventions

- **Backend** (`backend/tests/<feature>/`): pytest, one module per module under test (`test_<module>.py`). API tests use `httpx.AsyncClient` against the FastAPI app. Anything touching the database uses the PostGIS Testcontainers fixture from `tests/conftest.py`; no ad-hoc containers. Mock only at the `integrations/` adapters (routing, LLM, email, fx); never the code under test or SQLAlchemy. Docker must be running; if it isn't, report it, don't skip.
- **Shared app:** API tests get one `create_app()` per worker (`app` fixture in `tests/conftest.py`), reset per test (dependency overrides, `app.state`); the `make_actor` fixtures give the first actor of a test the shared app and every further actor a fresh `create_app()`, so per-actor `actor.app.dependency_overrides` never reach another actor; a test that needs a different app (lifespan, settings at create time) calls `create_app()` itself. Never leave state on the shared app outside `app.state` or `dependency_overrides`.
- **Frontend** (test next to the code as `<name>.test.ts(x)`): Vitest with Testing Library. Mock the network at the `apiFetch` boundary; don't mock React Query.
- **Testing Library names:** a string `name` matches exactly (no `exact` option, unlike Playwright). A regex button `name` that targets a whole short label is anchored at both ends (`/^Save$/`); unanchored regexes are only for deliberate partial matches.
- **Security cases** to cover where relevant: access to another user's trips, bookings or documents; untrusted input (inbound emails and LLM output validated against a schema); missing or invalid session; upload paths and file types.
- **Naming:** test names state the behavior, e.g. `test_rejects_access_to_foreign_trip` or `shows error when start fails`.
- **Focused backend run** is `uv run python scripts/run_tests.py --direct`: it runs `tests/<pkg>` of the directly changed feature packages (branch diff vs `origin/dev` plus uncommitted and untracked files; `--base REF` overrides). The local gate (`next-task-test full`, `next-task-deps`) runs the full backend suite with `uv run python scripts/run_tests.py --all`. The default mode (`uv run python scripts/run_tests.py`) runs the affected import closure, which matches what CI on `dev` selects (`tests.yml`); it skips pytest when no backend test is affected. A failed git diff or a change to `pyproject.toml`, `uv.lock`, `src/rumbo/config.py`, `src/rumbo/common/`, `migrations/` or `tests/conftest.py` (or other test config) runs the full suite in every mode.
- **Focused frontend run** passes the changed dirs (`pnpm vitest run src/features/trips src/shared/api`). Run `pnpm test` instead if `package.json`, `pnpm-lock.yaml`, `vite.config.ts`, `src/app/` or `src/test/` changed.

### CI

- `ci.yml` (push/PR to `dev`): path filter, then `tests.yml` with lint, types and only the affected tests (no build): backend `tests/<pkg>` targets from `backend/scripts/affected_tests.py` (import graph; `backend/scripts/*` selects `tests/ci` and `docker-compose.prod.yml` selects `tests/deploy`, which is also in the backend path filter; `FULL` for common/, migrations, config, conftest, workflow changes), frontend `vitest run --changed BASE` plus the tests that scan sources via fs (`frontend/scripts/fsTests.mjs`). No base, an all-zero base or a failed `git diff BASE...HEAD` runs the full area. No e2e or visual tests on `dev`. The frontend filter also lists the backend files that frontend fs-tests read (kept in sync by a test of `fsBackendPaths` in `frontend/scripts/fsTests.mjs`); the docker filter includes the dependency manifests and lockfiles; a `scripts` job runs shellcheck and the stubbed script tests on `scripts/**` changes. Renovate (actor `renovate[bot]`, or a push whose head commit author is `renovate[bot]`: its PRs, rebases and the squash merge of its PRs, whoever merges) gets smoke checks only (`smoke` input of `tests.yml`): backend lint, format, mypy and the fixed smoke tests (`tests/integrations`, `ai_settings`, health, lifespan, config), frontend lint, `tsc -b` and `pnpm build`, no vitest; Renovate rebases only on conflicts (`rebaseWhen`). A push to `dev` whose head commit is `Merge pull request #N` runs no jobs (the PR already ran them). `release.yml` stays full.
- `release.yml` (push to `prd`): the full suite, production build (in the e2e job), Playwright e2e and visual tests via `tests.yml`.

### E2E conventions (Playwright, `frontend/`)

- Specs live in `frontend/e2e/`, one per feature flow (`<feature>.spec.ts`). The `/api` is mocked at the network level: import `test` and `expect` from `e2e/fixtures/api.ts` and register responses with `api.mock(method, path, { status, body })` (path without query string); an unmocked `/api` call fails the test. Shared fixtures and mock data go in `e2e/fixtures/`.
- Phone specs are named `phone*.spec.ts` and run in the Playwright project `phone` (iPhone 13 device on chromium, touch, Vite dev server, at most 2 workers; drive real touch through CDP `Input.dispatchTouchEvent` with the helpers in `e2e/fixtures/phone.ts`, e.g. `mapGestures`); its setup project `phone-warmup` (`phone-warmup.phone.setup.ts`) visits every route the specs use first, so add new routes or lazy sheets there; `chromium` ignores them. Run with `pnpm e2e --project=phone`.
- Service worker / PWA specs are named `pwa*.spec.ts` and run in the Playwright project `pwa` against the production build via `vite preview`; all other specs run in `chromium` against the Vite dev server. `pnpm e2e --project=chromium` skips the build; `E2E_SKIP_BUILD=1` (or `true`) reuses an existing `dist/`; any other value, including `0` or empty, builds first.
- Focused: `pnpm e2e e2e/<feature>.spec.ts`. Run the full `pnpm e2e` if `src/app/`, `src/shared/`, `e2e/fixtures/`, `playwright.config.ts`, `vite.config.ts` or `pwa-manifest.ts` changed.
- Each `pnpm e2e` run picks its own port (`e2e-config/port.ts`): a random port in 20000-39998 for the dev server, the preview server on the next one. The config writes it into `E2E_PORT` before the workers start, so workers and the global setup agree. Two runs in one checkout (or in parallel worktrees) therefore don't collide. `E2E_PORT=<n>` pins the dev port (preview on n+1); pin it only for one run at a time. The dev and preview servers run with `--bypass-lock` because Vite's command lock refuses a second server for the same project. Two runs that draw the same port clash on `--strictPort`: rerun. Two runs at once share the CPU, so on a busy machine give each `--workers=1`; at the default worker count they time out. Concurrent `pwa` runs in one checkout still share `dist/`: Vite's build lock makes an overlapping `pnpm build` fail, and a later rebuild replaces the dist a running preview serves, so run `pwa` specs one at a time (or build once and use `E2E_SKIP_BUILD=1`).
- A Playwright global setup (`e2e-config/warmup.setup.ts`) crawls the dev server's module graph once before the specs, chromium workers are capped (2 on CI, at most 4 locally) and the e2e dev server runs with `E2E_NO_WATCH=1` (no file watching), so cold-module loads and mid-run reloads don't time out specs.

### Dependency updates (`next-task-deps`)

- Frontend: `pnpm install --frozen-lockfile` (on failure `pnpm install` and commit the lockfile), `pnpm update` within ranges (never `--latest`), `pnpm outdated` for what's left.
- Backend: `uv sync --locked` (on failure `uv sync` and commit the lockfile), `uv lock --upgrade` within ranges (dependencies are capped below the next major) then `uv sync`, `uv tree --outdated --depth 1` for what's left.

## Architecture

**Package-by-feature** in `backend/src/rumbo/`, each feature with its own `models.py` (SQLAlchemy), `schemas.py` (Pydantic), `service.py` and `router.py`:

```
rumbo/
├── main.py, config.py
├── common/          db session, errors, auth dependencies
├── integrations/    adapters: routing (ORS), geocoding (MapTiler), fx (ECB), llm (Anthropic/OpenAI-compatible/Gemini), email (SMTP, IMAP)
├── auth/            users, magic link, sessions
├── trips/           Trip, Day, Stop, Route
├── bookings/        Booking + email import
├── budget/          Expense, multi-currency
├── planner/         AI drafts, feasibility checks, reflow
├── assistant/       AI chat: sessions, tool loop, confirm-before-write
├── ai_settings/     per-user provider configs (Anthropic, OpenAI-compatible, Gemini), encrypted keys, usage
└── pois/            campsites, charging stops, tolls/vignettes
```

**Rules:**

- Routers stay thin; logic lives in services. The API returns Pydantic schemas, never ORM objects.
- External services are only reached through `integrations/`; features never import an SDK directly. `integrations/` imports no feature.
- **LLM output and inbound emails are untrusted:** validate against a schema, never execute or trust them blindly; the user confirms AI changes before they are saved.
- Every query is scoped to the current user's trips (owner or collaborator).
- Alembic owns the schema; never edit an applied migration. Primary keys are UUIDs.
- Never store secrets in plain text or log them. User API keys are encrypted via `common/crypto.py` and only a hint leaves the server.
- AI is opt-in: every AI endpoint requires the user's own valid API key (`require_ai`); everything else works without it.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:1105d646 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/core-concepts/sync-concepts.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->
