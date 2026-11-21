# Rumbo — Project Handoff

_Last updated: 2026-11-11_

## What is Rumbo?
A trip-planning app (inspired by stippl.io) focused on three niches:
1. **Road trippers** (car/van/EV)
2. **Budget backpackers**
3. **City trips**

Name: **Rumbo** (Spanish for "course/direction"). Short, multilingual, brandable.
Tagline: **"Find your course."** Start page subline: "Plan road trips, backpacking and city trips together, offline-ready."
Initial market consideration: DACH region (German + English).

## Positioning
Stippl is a generic, manual, map-based planner. Rumbo differentiates by:
- Serving specific niches deeply instead of everyone broadly
- Smart planning (AI drafts + feasibility checks) instead of fully manual
- Working reliably offline on the road

## MVP scope
1. **Map-based itinerary planning**: days, stops, routes on a map
2. **Booking import**: parse forwarded confirmation emails into the itinerary
3. **Offline mode**: maps, itinerary, tickets available without connection
4. **Headline feature: AI itinerary drafts + feasibility checks**
   - e.g. "10 days Portugal, by van, low budget" → editable plan
   - Flag unrealistic drive times, closed venues, bad weather days
   - Auto-reflow day when a stop changes

### Niche features (MVP or early follow-up)
**Road trips**
- Campsites, fuel / EV charging stops
- Daily driving-time limits
- Tolls & vignette info per country

**Budget backpackers**
- Daily budget tracker, multi-currency
- Expense splitting between trip members, with settle-up

- Cheap accommodation/transport hints

**City trips**
- Plan inside the city: the picked city is the trip destination, one day per date, "Explore nearby" (sights, museums, food, cafés, bars, parks) around the day's last stop or the destination
- Walking legs (ORS foot-walking), no toll/vehicle UI, no drive-time/toll/EV warnings
- Public transport: decided 2026-11-20, planned as rumbo-772 (see Decisions); stored city bounding boxes and several cities at creation were added 2026-11-17

## Later ideas (post-MVP)
- Group travel: voting, per-person views, private planning notes and per-member day participation are built
- Live flight status (no free flight API; train status for DE/CH is built, see Decisions)
- Document vault (passport, visa, insurance) with expiry reminders
- "Today" view for on-trip use
- Trip story is built (journal, photos, GPX track, printable story with auto photobook layouts)
- Shareable/copyable itinerary templates

## Not a business

Rumbo is a personal project: built for my own trips, self-hosted, and open for others to use. No monetization, no paid tiers, no affiliate links. Users bring their own AI API key.

## Decisions
- **Tech stack (2026-11-08):** installable PWA. React + Vite + TanStack Router/Query, MapLibre, Dexie; Python FastAPI + PostgreSQL/PostGIS. Details in `CLAUDE.md`.
- **Data model (2026-11-08):** approved, see `docs/DATA_MODEL.md`.
- **AI flow (2026-11-08):** approved, see `docs/AI_FLOW.md`. Opt-in, bring-your-own-key, Anthropic / OpenAI-compatible / Gemini.
- **No own deployment (2026-11-09):** Rumbo ships only the dev compose; everything is configured via the root .env.
- **Weather via Open-Meteo (2026-11-09):** keyless daily forecasts (requested for today..today+14) feed a `weather` feasibility warning and `GET /api/trips/{id}/weather`; days beyond the window get no forecast. Details in `docs/AI_FLOW.md`.
- **Not a business (2026-11-08):** personal, self-hosted, no monetization.
- **Tagline (2026-11-08):** "Find your course."
- **Login mail (2026-11-08):** plain SMTP; Mailpit in dev.
- **Exchange rates (2026-11-08):** ECB daily reference rates.
- **Email import (2026-11-08):** IMAP polling of one mailbox, plus-address per user.
- **Offline map (2026-11-08):** tiles cached in a corridor around routes and stops, zoom 6-15 (built 2026-11-09: on-demand 'Make available offline', z15 overzoomed from z14 source tiles; 2026-11-10: no auto-refresh, an "outdated" hint with an Update button when the corridor changes, evicted tiles are detected and resumed).
- **Background jobs (2026-11-08):** separate worker process with APScheduler.
- **Design (2026-11-08):** Glass Coast, map-first with frosted glass surfaces. See `docs/DESIGN.md`.
- **Trip navigation (2026-11-11):** phones get the floating tab bar (Plan = day sheet expanded, Map = sheet at its peek, Budget, Bookings); All trips, Today, Members and Share stay in the header. See `docs/DESIGN.md`.
- **Trip navigation desktop (2026-11-21):** desktop (≥ 1024 px) gets a slim icon rail left of the 400 px panel: All trips, then Plan, Today, Bookings, Budget, Packing, Story (icon + label, current item highlighted). Members, Share, Export and the offline map control move into a header overflow (⋯) menu. Trip sub-pages (Today, Bookings incl. new/detail, Budget, Packing, Members) open inside the panel with the map mounted and showing the whole-trip overview; Story keeps its full-width page with the rail visible. This replaces the earlier desktop rule (header links, no rail). Phone decision unchanged. See `docs/DESIGN.md`, Desktop layout.
- **City trips (2026-11-11):** third niche, added as a `city_trip` travel style. First version shipped the label and AI context; in-city planning followed the same day (see the trip destination decision below). The tagline stays unchanged; the start-page subline was changed on 2026-11-11 (see the start-screen decision below).
- **Start screen and new trip (2026-11-11):** the start screen is a Next-up home (nearest upcoming trip, Later list, past trips, "Plan a new trip"), mock B. "Plan a new trip" opens a "Where to?" sheet over the map (left panel on desktop), mock A. Trip title defaults to the picked place's name ("New trip" if none), editable later; the picked place becomes the trip destination (and Day 1's first stop, except for city trips, see below); creating works offline through the outbox. The Next-up route preview is a simple SVG line through the trip's stop coordinates from the local store (no tiles). Editing a trip keeps the full form; budget, vehicle and members are set after creation. Start-page subline: "Plan road trips, backpacking and city trips together, offline-ready." Details in `docs/DESIGN.md`.
- **Trip destination and in-city planning (2026-11-11):** every trip stores the place picked in "Where to?" as `trips.destination_place_id` (a shared-cache search place; area = point plus default search radius, refined by the stored geocoder bbox since 2026-11-17); road trips and backpacking also keep it as Day 1's first stop, city trips do not. Creating a trip with dates generates one day per date (max 60); later date edits only append missing days, shortening never deletes. Add-stop search is biased to the day's last stop, else the destination. City trips get "Explore nearby" (Overpass, six categories), walking legs (ORS foot-walking) and no toll/vehicle UI or drive-time/toll/EV checks; weather, opening hours, day overfull, budget and no-overnight stay.
- **Stays (2026-11-11):** a trip has ordered stays (place + nights >= 1) for all travel styles; `days.stay_id` (nullable) links a day to its stay, and a stay of N nights owns N consecutive days. Changing nights adds or removes days at the end of the stay (confirm when stops would go) and shifts later days; with a start date, end_date follows the day count. Deleting a stay asks keep-days vs delete-days. Deleting a single day of a stay sets its nights to the remaining day count, and deleting its last day deletes the stay (REST, sync and local alike, 2026-11-18). Nights are 1..365. Copying a shared trip copies its stays (place, order, nights; never notes). Add-stop search, Explore nearby and Today use the day's last stop, else its stay place, else the trip destination. Over sync the server stores stay rows only and the client creates, deletes and shifts the days itself (stay deletes are pushed after days); the REST API does the day work server side. City-trip legs between two stays are transfers (not walked, not routed). AI drafts may propose stays and are applied whole; the assistant can change a stay's nights with confirm-before-write. Existing city trips with a destination got one stay over all their days (migration 0027).
- **German UI (2026-11-11):** react-i18next + i18next; language = user setting, else the cached locale (offline), else the browser language when de, else en; English fallback for missing keys. JSON catalogs per feature namespace in `frontend/src/locales/{en,de}/`, discovered automatically (keys are not type-checked; a test guard fails on missing en keys and checks de/en parity). Server issues carry a code + params and render from catalogs in German; English shows the server text unchanged. AI prompts get the reply language from the user setting. German copy uses du-form. Out of scope: other languages, translated map labels.
- **GPX and calendar export (2026-11-11):** client-side generation from the local store, no server endpoint and no calendar subscription URL. GPX 1.1: one waypoint per stop, one track per routed leg, whole trip or one day. .ics: trip days as all-day events (only with a start date, stop list in the description), bookings as timed events written in UTC (whether to add the place timezone via TZID is open: rumbo-zmi.132). Export sits in the trip header on phones (icon) and in the header overflow (⋯) menu on desktop (2026-11-21), available to viewers and offline.
- **Notifications (2026-11-13):** in-app list for all users; Web Push only with VAPID keys in `.env` (off without them). One on/off switch per device, plus per-kind push preferences per user (see below). Push text is rendered server-side in the recipient's language; delivery is at-most-once (a worker crash may drop a push, never repeats one), failed sends retry with backoff for up to 24 h. Notification and PushSubscription are online only (not synced). The bell is on the home screen only for now (placement elsewhere is open: rumbo-zmi.134).
- **Live train status (2026-11-13):** providers DB Timetables (DE) and opentransportdata.swiss OJP (CH), official free keys in `.env`, each off without its keys; provider by the start station's country; flights out. Only train bookings with a train number and start/end places are polled (every 3 h from 48 h before departure, 30 min from 24 h, 5 min from 3 h, stopped after arrival). The status syncs read-only and shows last known offline. Alerts: cancellation, delay of 10+ min (again per +10 min), platform change, and connection at risk when the expected arrival plus 10 min transfer passes the next booking's start; planned stops are not checked yet (they have no date).
- **Shared packing list (2026-11-14):** one checklist per trip for packing and to-dos, synced like other trip data (offline via outbox). Items have a title, optional category and optional assignee (a trip member), checked state with who/when, and manual order. Editors edit and check; viewers read. Removing a member clears their assignments; items they checked stay checked without a name. Out of scope: named templates stored in the account, sharing templates between users, automatic suggestions without a request (quantities, copying from another trip and AI suggestions were added 2026-11-17, see below).
- **Trip story (2026-11-14):** per-day journal notes sync like other trip data and work offline (one note per author and day; viewers read). Photos need a connection: JPEG/PNG/WebP up to 15 MB (`RUMBO_PHOTO_MAX_BYTES`), EXIF stripped (taken_at kept), original resized to max 2560 px plus a 400 px WebP thumbnail, both encrypted like booking attachments; caption edit and delete by uploader or trip owner. One GPX track per day (2 MB, `RUMBO_GPX_MAX_BYTES`, max 50k points, simplified to <= 5000), shown in the story instead of the planned legs. Printable story at /trips/{id}/story (A4 print CSS, Save as PDF via window.print). No background GPS. Open: GPX track on the trip map (rumbo-zmi.142), photos offline (rumbo-zmi.143), who may edit other members' notes (rumbo-j9p.40).
- **Per-person views (2026-11-14):** bookings get optional travellers (trip members, stored in booking_travellers); an empty list means the booking is for everyone. Email imports default to the importing user; removing a member drops their traveller rows. Bookings and Today have an Everyone / Mine toggle (Mine = bookings I travel on plus everyone-bookings), remembered per trip on the device. Budget gets a My summary from local data (paid, my share, balance like the balances section, my average share per elapsed trip day vs. the trip daily budget). Open: whether the daily budget is per person (rumbo-zmi.145), unsplit personal expenses in My summary (rumbo-zmi.146).
- **Private planning notes (2026-11-17):** each member can keep one private note per trip, day and stop (`private_notes`, separate from the journal). Only the author reads and writes it (viewers too); sync pulls only the caller's own notes and treats another author's note like an unknown id. Removing a member deletes their notes, deleting a day or stop tombstones notes on it. Never in share links, trip copies, the story, exports or AI context. Plain text, no sharing.
- **Photobook story (2026-11-17):** the printable story at /trips/{id}/story is a photobook: a cover sheet (title, dates, first landscape photo as hero, overview map) and per-day A4 sheets whose photo layouts (hero, pair, one + two, 2x2 grid; max 4 photos per sheet, orientation-aware) are chosen automatically by a pure layout engine. Long day text gets its own sheet so photos never shrink away; Save as PDF waits until maps and images have loaded. Still printed by the browser; no server-side PDF, print service or manual layout picker.
- **Per-kind push preferences (2026-11-17):** account-level switches per kind group (train status = delay, cancellation, platform change, connection at risk; booking import; settle up; document expiry; poll closed; trip invite), stored as muted groups only (`notification_push_mutes`). A muted kind still creates the in-app notification but is never pushed or retried. The per-device switch stays; changing the switches needs a connection. Out of scope: muting per trip, quiet hours, email notifications, turning off in-app notifications.
- **Packing list extras (2026-11-17):** items have an optional quantity (1..999, synced; older clients that omit it keep the stored value). 'Copy items from another trip' copies title, category and quantity from another trip in the local store (works offline) as new unchecked, unassigned items in order, skipping titles already on the list (NFKC, case-insensitive, collapsed whitespace, same rule as the server). With the user's AI key, 'Suggest items' fetches up to 30 validated suggestions (style, dates, stays, countries, forecast; existing titles as untrusted text) into a review sheet; only ticked items are added, nothing is saved before confirm. The chat assistant can propose packing items the same way (one proposal per message). Suggestions count against the AI tips daily limit for now (own key: rumbo-zmi.158). Which trips count as 'my trips' for copying is open (rumbo-zmi.162).
- **City areas and several cities (2026-11-17):** places keep the geocoder's bounding box (4 nullable floats, all or none, validated; antimeridian-crossing boxes are dropped for now, rumbo-11y.135). For city trips, add-stop search and Explore nearby use the box of the day's stay place, else the trip destination (MapTiler bbox bias, Overpass inside the box); without a box or when it is larger than 30 km per side they fall back to point + radius; other travel styles are unchanged. A city trip without stops opens framed on the selected day's stay box, else the first stay's, else the destination's (also on the shared page, whose public payload now carries the destination box). 'Where to?' lets city trips pick several cities with nights each: one stay per city in order, one day per night, destination = first city, title 'A & B' / 'A, B & N more' within 200 characters, created offline through the outbox; with several cities the end date follows from the nights.
- **Lodging (2026-11-19):** stays are places (on city trips the city), and travellers add where they sleep as a lodging (hotel, hostel, campsite) covering one or more consecutive days. Lodging is its own synced entity (`lodgings`: trip, place, optional notes, optional accommodation booking link); `days.lodging_id` (nullable, like `stay_id`) so a night has at most one lodging and a stay can have several lodgings. A lodging whose last day goes away is deleted (REST, sync and local alike, same rule as stays). All travel styles; on city trips 'Add a stay' offers only settlements and areas, and hotels go through 'Add hotel' (name search biased to the stay's city box). Hotel-name search uses an optional self-hosted Photon (`PHOTON_URL`) with an Overpass fallback; name search is only in the lodging picker. Existing hotel stays are left as they are (no data migration). A day with a lodging counts as covered for the no-overnight check. Out of scope: price comparison or booking of hotels, lodging per traveller (a lodging is for the whole group), name search in the general place search.
- **Long-haul trips (2026-11-20):** night coverage is derived from transport bookings (no new entity, no lodging kind): a flight/train/bus/ferry booking that departs on day D and arrives on a later local date covers night D. Day assignment uses the departure date in the start place's time zone and the arrival date in the end place's zone. Travel days are days without a stay (the departure day does not belong to the destination stay); stay nights math is unchanged. One optional trip origin (`trips.origin_place_id`, 'Start and end') for all travel styles is both start and end; road trips with a vehicle profile route legs from and back to it (`route_legs.origin_end`), city trips reach their first stay by booked transport. Transport is added through the 'Add transport' sheet in the day view (a normal booking, offline-first); existing number fields are reused and ferries got `route_number`. Out of scope for now: live flight status, flight search, a separate end place, the origin on the public share page and in GPX/.ics export, jet-lag features, public transport routing.
- **Public transport for city trips (2026-11-20):** research in `docs/research/transit.md`. First a 'Take transit' deep link (Google/Apple Maps transit directions) on city-trip legs, then on-demand transit plans from the Transitous/MOTIS 2 public API behind a separate `TransitRouter` protocol in `integrations/routing/` (no new routing `Profile`), with a configurable base URL so self-hosters can point it at their own MOTIS. Transitous terms (non-commercial open-source, light use, User-Agent with contact, attribution) are accepted. Out of scope for now: a bundled self-hosted MOTIS container and Google/HERE bring-your-own-key transit. The open questions in the research doc are answered when rumbo-772 is planned with `/text-to-task`.

## Next step
All MVP epics are scoped in beads (`bd list -t epic`). Build in dependency order with `/next-task`.
