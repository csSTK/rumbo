# Rumbo data model (MVP draft)

_Status: approved 2026-11-08; updated 2026-12-04 to match the migrations and models (public holiday cache, migration 0058; share-link wishlist copies, migration 0052; earlier: trip wishlist, migration 0049; earlier: polls, poll option order, inbound emails). Built features are described in their sections; "Not in the MVP" lists what is still missing._

PostgreSQL 16 + PostGIS. Geometry is `geography(Point, 4326)` / `geography(LineString, 4326)`.

## Conventions

- **Primary keys are UUIDs, generated on the client** (`crypto.randomUUID()`), so trips can be created and edited offline and synced later without ID remapping.
- Every synced table has `created_at`, `updated_at`, `version` (int, incremented on each write) and `deleted_at` (soft delete, so deletions sync to offline devices).
- A `days` or `stops` delete pushed by an undo carries `data.undo_with` (the `table:id` keys of the other changes of that undo). The client sends all changes of an undo in one push (an undo over 500 changes is not offered). The server runs the undo's stop moves and these deletes first, in one transaction, and rejects the whole undo with `undo_has_content` (photos, track, journal note, absence, stop, booking link or the pusher's private note was added) or `undo_outdated` (the row changed). Other members' private notes are left untouched and never cause a refusal. A delete without the key behaves as before.
- Money is `amount_minor` (int, cents) + `currency` (ISO 4217). Never floats.
- Dates without a time are `date`; times with a place are `timestamptz` plus the place's IANA `timezone`.

## Overview

```
User ─< TripMember >─ Trip ─< Day ─< Stop >─ Place
                        │      │
                        │      └─< RouteLeg (between consecutive stops)
                        ├─< Stay >── Place (Day >── optional Stay)
                        ├─< Lodging >── Place, (optional) Booking (Day >── optional Lodging)
                        ├─< WishlistItem >── Place, (optional) User (added_by)
                        ├─< Booking >── (optional) Stop
                        │      └─< TransportStatus
                        ├─< Expense >── (optional) Booking
                        │      └─< ExpenseShare >── User
                        ├─< ChecklistItem >── (optional) User (assignee, checker)
                        ├─< JournalEntry, JournalPhoto, TripTrack (per day, cascade with the day)
                        ├─< DayAbsence >── Day, User (member who skips a day)
                        ├─< Poll >── (optional) Day, User (creator)
                        │      ├─< PollOption >── Place
                        │      └─< PollVote >── User, PollOption
                        └─< PlannerRun (AI draft / feasibility check)
User ─< InboundEmail ─> Booking
User ─< Notification, PushSubscription, PushMute
User ─< CalendarFeed >── Trip (one active per user and trip)
User ─< Document >── (optional) Trip (private vault, set null on trip delete)
User ─< TripTemplate (private snapshot; optional source_trip_id hint, set null on trip delete)
User ── UserAiSettings (0..1) ─< UserAiProviderConfig
User ─< ChatSession >── Trip
             └─< ChatMessage
```

## Entities

### User
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| email | text, unique | login via magic link |
| display_name | text | |
| home_currency | char(3) | default for new trips, e.g. `EUR` |
| locale | text | `de`, `en` |
| theme | text | `system` (default), `light`, `dark` |
| inbox_token | text, unique | personal forwarding address `trips+<token>@…` |
| home_country | char(2), nullable | optional private home country (uppercase alpha-2, CHECK, migration 0076) for the price comparison on the budget page; never in member lists, sync, the share page, exports or AI |

Sessions and magic-link tokens live in `auth/` (hashed tokens, expiry); not listed here.

Price levels are not stored in the database: the bundled `planner/price_levels.json` (refreshed by hand) gives the tier per country, so stays and drafts carry no price columns.

### UserAiSettings
| Field | Type | Notes |
| --- | --- | --- |
| user_id | uuid | PK |
| active_provider | enum, nullable | `anthropic`, `openai_compatible`, `gemini`; null = AI off |

### UserAiProviderConfig
| Field | Type | Notes |
| --- | --- | --- |
| user_id, provider | uuid + enum | composite PK; one config per provider, as in Shipir |
| base_url | text | default per provider; `https` only, private addresses blocked unless allowed by the host admin |
| model | text | e.g. `claude-opus-5-5` |
| api_key_ciphertext | bytea | AES-GCM, master key from `RUMBO_SECRET_KEY`; never returned or logged |
| api_key_hint | text | e.g. `sk-ant-…a1b2` |
| status | enum | `valid`, `invalid` |
| verified_at | timestamptz | last successful connection check |
| last_error | text, nullable | safe message only, no key material |

AI is on only if `active_provider` points to a config with status `valid`. Removing a key deletes its config row. Not synced to the client.

### AiUsage
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| user_id | uuid | |
| feature | enum | `draft`, `repair`, `feasibility_text`, `extraction`, `chat`, `reflow`, `hints`, `import`, `packing` (since migration 0082) |
| provider | enum | |
| model | text | |
| input_tokens, output_tokens, cache_read_tokens | int | |
| created_at | timestamptz | |

For the user's own usage view and the daily limits. Deleted after 90 days.

### Trip
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| title | text | |
| start_date / end_date | date, nullable | null while still a rough idea |
| travel_style | enum | `road_trip`, `backpacking`, `city_trip` |
| vehicle_profile | enum, nullable | `car`, `camper`, `ev`, `motorbike` (road trips only) |
| max_drive_minutes_per_day | int, nullable | feasibility check threshold |
| ev_range_km | int, nullable | for charging-stop planning |
| daily_budget_minor + currency | int + char(3), nullable | budget tracker baseline |
| currency | char(3) | the trip currency: what `amount_trip_minor`, shares, balances and settlements are held in; set at creation (default: the owner's `home_currency`), changing it is a 409 once the trip has expenses or settlements (soft-deleted included); synced |
| cover_image_url | text, nullable | |
| destination_place_id | uuid, nullable | the place picked in 'Where to?' (all travel styles); FK to places `ON DELETE SET NULL`, indexed |
| origin_place_id | uuid, nullable | where the journey starts (home, departure airport); FK to places `ON DELETE SET NULL`, indexed; kept by `place_cleanup` |
| fuel_consumption_per_100 | numeric(6,2), nullable | litres (kWh for `vehicle_profile` ev) per 100 km for the road-trip fuel estimate; CHECK > 0 and <= 100 |
| fuel_price | numeric(10,4), nullable | price per litre (per kWh for ev) in `fuel_price_currency`; CHECK > 0 |
| fuel_price_currency | char(3), nullable | currency of `fuel_price`; CHECK: `fuel_price` and this are both null or both set |
| fuel_price_trip | numeric(14,6), nullable | server-owned: `fuel_price` converted into the trip `currency` at the ECB rate of `fuel_price_rate_date` |
| fuel_price_rate_date | date, nullable | server-owned: the rate date `fuel_price_trip` was converted with |

### TripMember
| Field | Type | Notes |
| --- | --- | --- |
| trip_id, user_id | uuid | composite PK |
| role | enum | `owner`, `editor`, `viewer` |
| joined_via_link_id | uuid, nullable | FK `trip_invite_links`, SET NULL (migration 0071); the group invite link the member joined through. Owners see it in the link list only; never in sync membership payloads, snapshots, clones or the share page |
| count_in_visited | boolean | NOT NULL, default true (migration 0072). The member's own Where I've been switch: when false, this trip's places, countries, days and stats are left out of their `/me/visited` result. Read and written only through `GET`/`PATCH /trips/{id}/members/me` (any role, own row only); never in the member list or in the sync memberships, so other members never see it |

MVP: one owner and optional editors/viewers. Per-person date ranges come later (group travel).

### TripInvite
Pending invitation to a trip; becomes a TripMember only when the invitee accepts. Matched by email, so it works before the invitee has an account.
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK, cascade |
| email | string | normalised (lower case) |
| role | enum | owner, editor, viewer |
| status | enum | pending, accepted, declined, revoked |
| invited_by_user_id | uuid? | FK, set null |
| resolved_at | timestamptz? | when it left `pending` |
| created_at / updated_at | timestamptz | |

Unique pending invite per `(trip_id, email)` (partial unique index where `status = 'pending'`); a declined or revoked invite can be re-issued. No expiry: owners revoke. The invite response never says whether the address has an account. Accept locks the row, creates the membership with `ON CONFLICT DO NOTHING` and is idempotent; a revoked or declined invite cannot be accepted (409). Trips sync only for members, so nothing syncs before accept.

### TripShareLink
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK trips, cascade |
| token_hash | text, unique | SHA-256 of the random link token; the token is shown once and never stored |
| created_by_user_id | uuid, nullable | FK users, set null |
| revoked_at | timestamptz, nullable | at most one unrevoked link per trip (enforced by the service and by the partial unique index `uq_trip_share_links_one_active` on `trip_id` where `revoked_at IS NULL`) |
| include_origin | boolean, NOT NULL, default false | owner opt-in (migration 0050): the public view and share-link copies carry the trip origin (name and coordinates, no place id) and its origin legs only when true; PATCH toggles it and keeps the token |
| include_wishlist | boolean, NOT NULL, default false | owner opt-in (migration 0052, existing links off): share-link copies (`POST /api/shared/{token}/copy`) take the live wishlist items only when true; never in the public view; PATCH (`set_link_options`) toggles it and keeps the token |

Public view (`/api/shared/{token}`) exposes only title, dates, travel style, days, stops (kind, times, place name and coordinates) and computed route lines. With `include_origin` on it also exposes the trip origin (name and coordinates) and its origin legs. The wishlist is never in the public view, whatever the flags.

### TripInviteLink (`trip_invite_links`)
Group 'join this trip' link (migration 0071). Owners only; never synced.
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK trips, cascade |
| role | enum | `editor` or `viewer` (CHECK); never `owner` |
| token_hash | string(64), unique | SHA-256 of the random token (`hash_token`); the token is shown once on create and rotate, never stored |
| created_by_user_id | uuid, nullable | FK users, set null |
| expires_at | timestamptz | chosen at creation: 1, 7 (default), 14 or 30 days |
| max_uses | integer | 1..100 (CHECK); the API defaults to 20 |
| use_count | integer | 0..max_uses (CHECK); counts joins that added a member, not repeat joins |
| revoked_at | timestamptz, nullable | set by revoke; rotate keeps the row and replaces `token_hash` |
| created_at / updated_at | timestamptz | |

Partial unique index `uq_trip_invite_links_one_active` on `(trip_id, role)` where `revoked_at IS NULL`: one active link per trip and role. An expired or used-up link that is not revoked does not block a new one. A link is usable when it is not revoked, not expired, not used up and the trip is alive; every other token gets the same 404 `invite_link_invalid`. Joins lock the trip row, then the link row, so `use_count` never exceeds `max_uses` and the link-join cap (50 members, 409 `trip_full`) holds under concurrency. A removed member may rejoin while the link is valid.

### CalendarFeed (`calendar_feeds`)
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK trips, cascade, indexed |
| user_id | uuid | FK users, cascade; the member the feed belongs to |
| token_hash | text (64), unique | SHA-256 hex of the random URL token; the token is shown once and never stored |
| revoked_at | timestamptz, nullable | set by rotate, revoke, and when the member is removed or leaves |
| created_at / updated_at | timestamptz | |

At most one active feed per member and trip: partial unique index `uq_calendar_feeds_one_active` on (`trip_id`, `user_id`) where `revoked_at IS NULL`. Revoked rows do not block a new feed. Each member sees and revokes only their own feed. The public URL `/api/calendar/{token}.ics` is built from live trip data and only the allowed columns (`calendar_feeds/content.py`); a rejoining member does not revive an old feed. Online only, never synced.

### Day
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | |
| position | int | 0-based, unique per trip; date = `trip.start_date + position` |
| title | text, nullable | e.g. "Coast drive" |
| notes | text, nullable | |
| overnight_stop_id | uuid, nullable | where you sleep (campsite, hostel) |
| stay_id | uuid, nullable | the stay this day belongs to (any travel style; null = travel day or no stay); FK to stays `ON DELETE SET NULL`, indexed |
| lodging_id | uuid, nullable | where the group sleeps that night (see Lodging); FK to lodgings `ON DELETE SET NULL`, indexed |

A day has a position instead of its own date, so moving the trip's start date shifts every day at once.

### Stay
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | cascade on trip delete |
| place_id | uuid | FK to places (restricted: a stay's place is kept by the orphan purge) |
| position | int | 0-based, unique per trip among live stays (soft-deleted ones free it); CHECK >= 0 |
| nights | int | CHECK >= 1; set by the user, not derived from the days |
| notes | text, nullable | |

A run of nights at one place, for any travel style (existing city trips got one stay at their destination, backfilled by migration 0027). Days point at their stay through `days.stay_id`, so a stay can cover several days. Sync columns (`version`, `deleted_at`) as usual.

### Lodging
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | cascade on trip delete, indexed |
| place_id | uuid | FK to places (restricted, like `stays.place_id`: a lodging's place is kept by the orphan purge), indexed |
| booking_id | uuid, nullable | the accommodation booking this lodging comes from or is linked to; FK to bookings `ON DELETE SET NULL`, indexed; deleting its booking keeps the lodging (link cleared, version bump); a retype away from accommodation/campsite clears it too |
| notes | text, nullable | |

Where the group sleeps (hotel, hostel, campsite) on one or more days of the trip, for all travel styles. A lodging is for the whole group (no travellers). Days point at their lodging through `days.lodging_id`, so a night has at most one lodging and a stay can have several lodgings (switching hotels mid-stay); the days of a lodging are consecutive by position: the lodgings REST API and the day PATCH (`lodging_id`, `position`) reject a change that would split them with 422; sync writes of days do not check it. Deleting a lodging sets its days' `lodging_id` to null (the days stay). Deleting its booking keeps the lodging. Sync columns (`version`, `deleted_at`) as usual.

### Stop
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| day_id | uuid | |
| position | int | order within the day |
| place_id | uuid | |
| kind | enum | `sight`, `food`, `sleep`, `fuel`, `charging`, `transport`, `other` |
| planned_arrival / planned_departure | time, nullable | local time at the place |
| duration_minutes | int, nullable | used by reflow when times are empty |
| notes | text, nullable | |
| source | enum | `manual`, `ai`, `import` |
| hours_confirmed_for | date, nullable | since migration 0085: the trip date a member confirmed the stop is open ("It's open / I've booked"); editors and owners only, synced |

`hours_confirmed_for` counts only while it equals the date of the stop's day (trip start plus day position): then `closed`, `closed_all_day` and `closes_during_visit` skip the stop (and the device hides its cached warnings and the opens-later hint). Moving the stop to another day or shifting the trip brings the checks back without a write; changing the arrival time keeps it. Changing the stop's place clears it unless the same change sends a new value. Reflow, Fix this day, the fix suggestion and the chat's `get_day` mark such a stop `confirmed_open: true`. Trip copy, templates, the share page and exports do not carry it.

### Place
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| name | text | |
| location | geography(Point) | GIST index |
| address | text, nullable | |
| country_code | char(2) | for tolls/vignettes and currency hints |
| timezone | text | IANA |
| category | text, nullable | campsite, hostel, viewpoint, charger, ... |
| external_ref | text, nullable | e.g. `osm:node/123`, unique when set |
| opening_hours | text, nullable | OSM `opening_hours` syntax, for "closed that day" checks |
| opening_hours_checked_at | timestamptz, nullable | server-owned: when the opening-hours fill last looked this place up (NULL = never); stored hours of current and upcoming trips are refreshed 30 days after it, replaced only by a found rule that differs; partial index `ix_places_opening_hours_missing` on it where `opening_hours IS NULL`; not in sync rows, not copied by snapshots or clones |
| price_hint_minor + currency | int + char(3), nullable | backpacker budget hints |
| bbox_min_lon, bbox_min_lat, bbox_max_lon, bbox_max_lat | float, nullable | geocoder bounding box of an area place (a city); all four set or all NULL (CHECK: ranges, min_lat < max_lat; min_lon > max_lon means the box crosses the antimeridian (Fiji, Chukotka) and spans east over ±180°, at most 180° wide; min_lon = max_lon is rejected); API and sync expose `bbox` = `[min_lon, min_lat, max_lon, max_lat]` or null; invalid provider boxes are dropped |

Shared cache of places across users (OSM data is public). User-created places get no `external_ref`.

### RouteLeg
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | |
| from_stop_id / to_stop_id | uuid, nullable | consecutive stops, also across days; one is NULL on an origin leg |
| origin_end | text, nullable | `NULL` for stop-to-stop legs; `start` = origin -> first stop (`from_stop_id` NULL), `end` = last stop -> origin (`to_stop_id` NULL). CHECK `ck_route_legs_origin_end` enforces the combinations; the downgrade deletes origin legs |
| mode | enum | `drive`, `walk`, `transit`, `ferry`, `flight` |
| distance_m / duration_s | int | from OpenRouteService |
| geometry | geography(LineString), nullable | simplified, for the map and offline use |
| toll_countries | char(2)[] | countries needing tolls/vignettes |
| low_emission_zones | jsonb, nullable | zones the leg crosses (snapshot, migration 0068); `NULL` = not checked yet (older legs, no backfill), `[]` = checked, none |
| computed_at | timestamptz | recompute when stops change |

Derived data: the server recomputes legs when stops change; clients never edit them.

### Booking
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | |
| stop_id | uuid, nullable | linked stop in the itinerary |
| type | enum | `accommodation`, `campsite`, `flight`, `train`, `bus`, `ferry`, `car_rental`, `activity`, `other` |
| provider | text, nullable | Booking.com, Deutsche Bahn, ... |
| confirmation_code | text, nullable | |
| starts_at / ends_at | timestamptz, nullable | check-in/out or departure/arrival |
| start_place_id / end_place_id | uuid, nullable | |
| price_minor + currency | int + char(3), nullable | |
| details | jsonb | type-specific fields (seat, platform, room), validated by a Pydantic schema per type |
| attachment_key | text, nullable | storage key of the encrypted ticket file (PDF, PNG or JPEG; the type is sniffed from the bytes on upload, not stored), in `RUMBO_STORAGE_DIR`, encrypted like other private files; not a public URL: the file is only served to trip members through the authenticated attachment endpoint (decrypted bytes, not cacheable by shared caches); the key never leaves the server (clients see `has_attachment`); server-owned, set and cleared only by the attachment endpoints; cached offline |
| timezone | text, nullable | IANA zone the booking's times are local to (validated); defaulted on create from the start place, else the stop's place, else the end place; clients group and show times in it, falling back to the viewer's zone when null |
| attachment_version | int, default 0 | bumped when the attachment is set, replaced or removed; offline clients refetch the ticket only on this |
| source | enum | `manual`, `email`, `file` (imported from an uploaded file; migration 0059) |
| inbound_email_id | uuid, nullable | FK to inbound_emails, ON DELETE SET NULL; the email the booking was confirmed from |
| traveller_ids | uuid[] (table `booking_travellers`) | who the booking is for; empty = everyone. Composite PK (booking_id, user_id), composite FK (trip_id, user_id) -> trip_members (deferrable), booking FK cascade. Writes are replace-all, validated as trip members (422 / sync `invalid`); synced as part of the booking (a change bumps its `version`). Email import defaults to the importing user. Removing a member drops their rows and bumps those bookings |

### InboundEmail
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| user_id | uuid | resolved from the `inbox_token`; cascade on user delete |
| message_id | text, nullable | dedupe key, unique per user together with `content_hash`: the Message-ID header; `sha256-id:<hex>` when it is longer than 200 chars; `sha256:<hex>` of the raw mail when there is none |
| content_hash | text, nullable | sha256 hex of the raw mail; part of the dedupe key so a forged mail reusing a Message-ID does not suppress the real one; null on rows from before migration 0021 |
| received_at | timestamptz | |
| subject, sender | text | |
| raw_object_key | text, nullable | AES-GCM sealed raw mail in `RUMBO_STORAGE_DIR/inbound_mail`; null = purged after `INBOUND_MAIL_RETENTION_DAYS` (default 30), the row and its drafts stay |
| status | enum | `pending`, `parsed`, `needs_review`, `failed`, `ignored`; `parsed` once every draft is confirmed or dismissed |
| kind | enum | `email` (default; every existing row) or `file` (an uploaded PDF, image, .pkpass or .ics; the file bytes are the sealed object under `raw_object_key`); CHECK `ck_inbound_emails_kind` (migration 0059) |
| file_name | text, nullable | file imports only: sanitised display name, max 200 chars |
| file_content_type | varchar(64), nullable | file imports only: the verified content type |
| file_size | bigint, nullable | file imports only: size in bytes |
| extracted | jsonb, nullable | `{ bookings: [draft] }`, each draft validated against the Booking schemas; a handled draft carries `confirmed_booking_id` or `dismissed` |
| error | text, nullable | fixed code, never mail or provider text: `ai_key_required`, `ai_key_invalid`, `ai_daily_limit`, `mail_unreadable`, `mail_too_large`, `no_readable_content`, `file_unreadable`, `image_input_unsupported`, `no_booking_found` (file rows only), `extraction_refused`, `extraction_invalid_output`, `ai_provider_error`, `extraction_failed` |
| extraction_attempts | int | failed transient attempts; `failed` after 3 (`MAX_ATTEMPTS`) |
| next_attempt_at | timestamptz, nullable | when a `pending` row is due again (backoff, or a 1 h daily-limit defer) |
| created_at | timestamptz | when the mail was stored; the purge age |

Untrusted input: extractions are never turned into bookings automatically. The user confirms each draft (`needs_review` → Booking).

### Expense
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | |
| day_id | uuid, nullable | for the daily budget view |
| booking_id | uuid, nullable | when the expense comes from a booking; must be a live booking of the same trip (422 otherwise); `POST /trips/{id}/bookings/{bid}/expense` creates one from the booking's price (payer = caller, local start date, equal split among the booking's travellers or all members; 409 `booking_expense_exists` while a live one exists, 422 `booking_no_price`) |
| paid_by_user_id | uuid | |
| category | enum | `accommodation`, `transport`, `fuel`, `food`, `activities`, `tolls`, `other` |
| amount_minor + currency | int + char(3) | original currency |
| amount_trip_minor | int | converted to the trip currency at `fx_rate` |
| fx_rate | numeric(18,8) | rate used at the time of entry |
| spent_on | date | |
| note | text, nullable | |
| split_method | enum | `none` (personal), `equal`, `exact`, `shares` |

### ExpenseShare
| Field | Type | Notes |
| --- | --- | --- |
| expense_id, user_id | uuid | composite PK; user must be a trip member |
| trip_id | uuid | denormalized from the expense so the composite FKs below can check membership and expense/trip agreement |
| share_minor | int | the user's part, in the trip currency |
| weight | int, nullable | for `shares` (e.g. 2 adults : 1 child) |

Rules: the shares of an expense always add up to `amount_trip_minor`; rounding cents go to the payer. With `split_method = none` there are no rows.

Participant FKs: payer, share holders and settlement parties reference `trip_participants (trip_id, user_id)` (migration 0087) through composite FKs, so budget rows can only name people who were members of their own trip. `trip_participants` (PK trip_id + user_id, trip and user CASCADE) is filled by a trigger on every `trip_members` insert (and backfilled from existing members) and never loses a row except with its trip, so a member who leaves or is removed keeps their budget rows. The FKs are `DEFERRABLE INITIALLY IMMEDIATE` (booking travellers and the checklist assignee use the same convention, see Booking and ChecklistItem). Contract for any hard delete of a whole trip: run `SET CONSTRAINTS ALL DEFERRED` before the delete, or delete the budget rows first. No such job exists yet; the budget model tests exercise the deferred delete. Leaving and removal: a member whose balance from live rows is zero (settled, or only deleted expenses and settlements) may leave or be removed; the `trip_members` row goes, so access, member lists, sync, invites and access checks end at once, while past expenses, shares and settlements stay and name the person as a former member (`GET /trips/{id}/former-members`, name only). Balances of the others do not change. A non-zero balance still blocks with `409 member_has_budget_entries` (settle up first). Rejoining by invite inserts a new member row and reuses the participant row. New expenses cannot name a former member; existing ones stay editable, and settlements name current members only. A change to an old expense, a delete or restore of an expense or a delete of a settlement is refused with `409 former_member_entry` (rolled back) when it would leave a former member with a non-zero balance; note, category, day and no-op edits pass. In the sheet such an expense shows its payer by name and locks amount, currency, payer and split.

Balances are **computed, not stored**: per member, `paid − owed` across the trip's expenses. "Settle up" suggests the fewest transfers (greedy match of debtors and creditors).

### Settlement
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | |
| from_user_id / to_user_id | uuid | |
| amount_minor + currency | int + char(3) | trip currency |
| settled_on | date | |

A recorded payment between members; it counts towards the balances. `currency` is the trip currency and is set by the server (a client-sent value is ignored or rejected).

### FxRate and FxFetch
Cache tables, not trip data and not synced. `fx_rates (rate_date, currency, rate)`: ECB daily reference rates, units of `currency` per 1 EUR. `fx_fetches (fetch_date, kind)`: one row per day and kind (`daily` | `history`) an upstream fetch was attempted, success or not, so the ECB is called at most once a day per kind.

### ChecklistItem

One item of a trip's shared packing list.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK trips, cascade, indexed |
| title | text (max 200) | |
| category | text, nullable (max 50) | free text, e.g. "documents", "clothing" |
| quantity | int, nullable | 1..999 (CHECK `quantity`); null = no quantity. An update that omits it keeps the stored value, an explicit null clears it |
| assignee_user_id | uuid, nullable | must be a trip member (composite FK) |
| checked_at | timestamptz, nullable | set when the item is checked off |
| ever_shared | bool | default false. True once the item was created shared or switched to shared, never reset; server-set, not in sync rows. Only such an item sends other members a tombstone when it turns private or changes while private (migration 0054, backfilled true for shared items) |
| checked_by_user_id | uuid, nullable | FK users, ON DELETE SET NULL. Only set on a checked item (CHECK). Membership of the checker is validated by the service |
| position | int | `>= 0`; two position spaces: shared items (`private_user_id` null) unique per trip, private items unique per (trip, owner), both among live rows (a soft-deleted item frees its position); a private write never renumbers other rows |

Also `version` and `deleted_at` (SyncMixin). `assignee_user_id` references `trip_members (trip_id, user_id)` through a composite FK, `DEFERRABLE INITIALLY IMMEDIATE`, NO ACTION, the same way as the budget tables (hard-delete contract: see Expense, Member FKs). Trade-off: removing a member who is still assigned is blocked at DB level until the service clears `assignee_user_id` (`trips.service.remove_member` does, in the same transaction).

Checked items are shared state: removing the member who checked an item does not un-check it. `checked_by_user_id` is a plain FK to users with ON DELETE SET NULL, so the item stays checked with no checker.

### WishlistItem (`wishlist_items`)

Places a trip has saved for later, not yet planned into a day. Shared by the trip's members (editors and owners write, viewers read). Migration 0049.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK trips, cascade, indexed |
| place_id | uuid | FK places, NO ACTION (restricted, like lodgings): a saved place is kept by the orphan purge while any item (soft-deleted too) references it. Fixed after creation: a sync update cannot change it |
| note | text, nullable (max 2000) | CHECK `note_length` |
| category | text, nullable (max 50) | free text, no preset keys (CHECK `category_length`) |
| added_by_user_id | uuid, nullable | FK users, ON DELETE SET NULL; set by the server from the session on create (ignored from clients), so the item stays on the list when its adder is deleted |
| position | int | `>= 0` (CHECK `position`); unique per trip among live rows (a soft-deleted item frees its position); the service keeps positions contiguous |

Also `version` and `deleted_at` (SyncMixin). A plain FK to `places`, not a composite one: items have no travellers or assignees.

Places are shared cache places (from search or the geocoder) or, for Google Takeout KML rows with coordinates only, a user place created at commit. Duplicates are not rejected by the API: the import review flags rows whose place is already listed (same place, or within about 30 m) and leaves them unselected, and the add search shows a status line for a place already listed. The import preview writes no wishlist items (geocoded matches are stored as shared-cache places, as place search does); the commit appends the selected items in order, all or nothing. Never part of AI context, the public share view, GPX/.ics export or the story. A share-link copy takes the live items (non-deleted places; place, note, category, order renumbered from 0, added by the copier) only when the link's `include_wishlist` is on (see TripShareLink).

### PrivateNote

A planning note only its author sees. Targets the trip (`day_id` and `stop_id` both null), a day or a stop. Synced; pulls and writes are scoped to the author, so another member's note is invisible (a push for it is rejected like an unknown id). Every trip member, viewers included, writes their own. Never part of share links, trip copies, assistant/planner context or the story.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK trips, cascade, indexed |
| author_user_id | uuid | FK users, ON DELETE CASCADE (deleting the user deletes the notes) |
| day_id | uuid, nullable | FK days, cascade |
| stop_id | uuid, nullable | FK stops, cascade |
| text | text | trimmed, 1..20000 chars (the service) |

CHECK: at most one of `day_id` / `stop_id`. Partial unique indexes: one live note per author and target (trip, day or stop); a soft-deleted note frees the target. Also `version` and `deleted_at` (SyncMixin). Cleanup: removing or leaving a member hard-deletes their notes in `trips.service.remove_member`; soft-deleting a day or stop (also through stays) soft-deletes the notes on it and clears their text, so the author's devices pull a tombstone.

### JournalEntry

A per-day note of the trip journal. Synced like the other day content.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| day_id | uuid | FK days, cascade, indexed |
| author_user_id | uuid, nullable | FK users, ON DELETE SET NULL. Plain FK, not a trip member composite, so removing a member never blocks on it |
| text | text | required |

Also `version` and `deleted_at` (SyncMixin).

### DayAbsence

A trip member who does not take part in a day. Absences are stored, not participations, so with no row everyone takes part. Synced; created by editors and owners for any member (viewers read only). Rows are immutable: undo by deleting, then create again.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK trips, cascade, indexed |
| day_id | uuid | FK days, cascade |
| user_id | uuid | FK users, cascade; must be a trip member when created (checked by the service). Plain FK, not a trip member composite: removing a member soft-deletes their rows so clients pull tombstones |

Partial unique index `uq_day_absences_day_id_user_id` on `(day_id, user_id)` where `deleted_at IS NULL` (a second live absence is rejected `already_absent`). Also `version`, `deleted_at` (SyncMixin). Soft-deleted with their day (day delete, stay delete with days, nights reduced) and with their member (removal or leave).

### JournalPhoto

A photo attached to a day. Online only (uploads need a connection).

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| day_id | uuid | FK days, cascade, indexed |
| uploader_user_id | uuid, nullable | FK users, ON DELETE SET NULL |
| storage_key | text, unique | original in `RUMBO_STORAGE_DIR`, encrypted like booking attachments, EXIF stripped |
| thumb_key | text, unique | thumbnail file (400 px longest side, WebP), same storage, encrypted |
| width, height | int | CHECK > 0; size of the stored file (original resized to at most 2560 px longest side) |
| taken_at | timestamptz, nullable | kept from EXIF; EXIF itself is not stored |
| caption | text, nullable | at most 500 characters (API rule) |
| content_type | text | CHECK one of `image/jpeg`, `image/png`, `image/webp` |

Photos have no sync columns: they are hard-deleted (the file goes with the row).

### TripTrack

The GPX track imported for a day. It replaces the planned route in the trip story.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| day_id | uuid | FK days, cascade, UNIQUE (one track per day) |
| geometry | geography(LineString, 4326) | the track points, in order; from an uploaded GPX (`trkpt`, else `rtept`; max 2 MB and 50,000 points), simplified to at most 5000 points |
| point_count | int | CHECK >= 2 |
| source | text | CHECK `gpx` (the only source) |

Online only, no sync columns.

### TransportStatus

Live status of a train, bus, ferry or flight booking, polled from a status provider. Providers: free status sources cover Germany and Switzerland only (`db`, `sbb`), so flights are not covered yet.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| booking_id | uuid, unique | FK bookings, cascade. One row per booking. Only `flight`, `train`, `bus` or `ferry` bookings get one: enforced by the service, not the DB |
| trip_id | uuid | FK trips, cascade, indexed. Copy of the booking's trip so sync can scope rows; the service sets it and it must match the booking |
| carrier_code + service_number | text, nullable | e.g. `LH` + `1234`, `DB` + `ICE 578`; from `Booking.details` |
| service_date | date | local departure date |
| status | text (CHECK) | `scheduled`, `on_time`, `delayed`, `cancelled`, `departed`, `arrived`, `diverted`, `unknown` (`TRANSPORT_STATUSES`) |
| scheduled_departure / scheduled_arrival | timestamptz, nullable | |
| expected_departure / expected_arrival | timestamptz, nullable | latest estimate |
| departure_platform / arrival_platform | text, nullable | gate or platform |
| delay_minutes | int, nullable | |
| provider | text (CHECK) | which status API delivered it: `db` or `sbb` (`TRANSPORT_PROVIDERS`) |
| fetched_at | timestamptz | when the provider answered |
| notified_status | text, nullable | last status a notification was sent for (impact check) |
| notified_delay_minutes | int, nullable | last delay a notification was sent for (impact check) |

Also `version` and `deleted_at` (SyncMixin). One row per booking, overwritten on each poll (current state, not a history). Polling runs server-side through `integrations/transport/`: every 3 h from 48 h before departure, every 30 min from 24 h before, every 5 min from 3 h before, stopped after arrival. Not-found far ahead creates no row.

**Impact check:** on a status change the server compares the new expected arrival plus a 10 min transfer buffer with the start of the trip's next booking and creates a `connection_at_risk` Notification when it no longer fits, e.g. "Your connection to ferry may be missed." Planned stops are not checked yet (they have a time of day only). The `notified_*` columns hold the state the last notification was sent for, so an unchanged status is not announced twice.

### Notification
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| user_id | uuid | FK users, cascade |
| trip_id | uuid, nullable | FK trips, cascade |
| kind | enum | `transport_delay`, `transport_cancelled`, `platform_change`, `connection_at_risk`, `booking_imported`, `settle_up`, `document_expiring`, `poll_closed`, `trip_invite`, `member_joined` (CHECK) |
| payload | jsonb | ids and values needed to render it, default `{}` |
| read_at | timestamptz, nullable | |
| pushed_at | timestamptz, nullable | when Web Push was sent |
| push_attempts | int | failed Web Push attempts so far, default 0, never negative |
| next_push_at | timestamptz, nullable | earliest next Web Push attempt (retry backoff) |
| created_at / updated_at | timestamptz | |

Online only, never synced. Indexes: `(user_id, created_at DESC)` for the list, `trip_id`, and a partial index on `created_at` where `pushed_at IS NULL` for the delivery job.

### PushSubscription
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| user_id | uuid | FK users, cascade |
| session_id | uuid | FK sessions, cascade, NOT NULL, indexed: the login session that subscribed (migration 0081). Signing out, 'sign out everywhere' and an expired session delete the row; subscribing again from the same browser (also another user's login) rebinds it |
| endpoint | text, unique | Web Push endpoint |
| p256dh, auth | text | subscription keys |
| user_agent | text, nullable | to show "this device" in settings |
| last_success_at | timestamptz, nullable | last successful push to this endpoint |
| created_at / updated_at | timestamptz | |

Online only, never synced. A user can have one subscription per device. `POST /api/push/subscriptions/check` tells the browser whether its endpoint is still bound to the calling session.

### PushMute (`notification_push_mutes`)
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| user_id | uuid | FK users, cascade |
| kind_group | text | `train_status` (transport_delay, transport_cancelled, platform_change, connection_at_risk), `booking_import`, `settle_up`, `document_expiry`, `poll_closed`, `trip_invite` (also `member_joined`) (CHECK); unique with `user_id` |
| created_at / updated_at | timestamptz | |

Only muted groups are stored; no row means push is on. A muted kind still creates the in-app Notification; the delivery job marks it handled (`pushed_at` set, no retry) without sending. API: `GET/PUT /api/notifications/preferences` (PUT changes only the listed groups). Online only, never synced.

Web Push works for installed PWAs, including iOS 16.4+ (home screen apps only). Expired endpoints (410) are deleted.

### Document
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| user_id | uuid | FK users, cascade; owner only, never shared with trip members |
| trip_id | uuid, nullable | FK trips, set null |
| kind | enum | `passport`, `visa`, `insurance`, `id_card`, `other` |
| title | text | |
| expires_on | date, nullable | reminders at 90/30/7 days |
| storage_key | text, unique | file in `RUMBO_STORAGE_DIR`, AES-GCM encrypted with `RUMBO_SECRET_KEY` |
| content_type, size | text, bigint | type sniffed from magic bytes |
| reminders_sent | smallint[] | thresholds already mailed; reset when `expires_on` changes |

### ChatSession
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| user_id | uuid | owner; sessions are private |
| trip_id | uuid | |
| title | text, nullable | |
| last_message_at | timestamptz | deleted after 90 days of inactivity |
| turn_started_at | timestamptz, nullable | lease of the chat turn in flight (NULL when idle; older than 10 minutes counts as crashed) |
| turn_token | uuid, nullable | owner of the lease; only that turn may release it |

### ChatMessage
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| session_id | uuid | |
| role | enum | `user`, `assistant`, `tool` |
| content | jsonb | content blocks as sent to / received from the API (append-only, so thinking blocks stay valid) |
| proposal | jsonb, nullable | change proposal shown as a card |
| proposal_status | enum, nullable | `pending`, `confirmed`, `rejected` |
| proposal_applied | jsonb, nullable | set when a confirm applies some ops of the proposal: `{op_indexes, undo, days}` (NULL otherwise; existing rows NULL) |

Not synced (online-only).

### PlannerRun
| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | |
| kind | enum | `draft`, `feasibility`, `reflow` |
| prompt | text | user input, e.g. "10 days Portugal by van, low budget" |
| status | enum | `running`, `proposed`, `applied`, `discarded`, `failed` |
| proposal | jsonb | proposed days/stops, or a list of issues |
| model | text | the Claude model used |
| error | text | user-facing failure message (`failed` runs) |
| error_code | text | machine-readable failure reason (`ai_key_removed`, `ai_key_rejected`, `ai_quota`, `ai_rate_limited`, `ai_refusal`, `ai_truncated`, `ai_invalid_output`, `ai_unavailable`, `timeout`, `unexpected`, `draft_failed`, `interrupted`); the UI links to AI settings for the key codes |
| created_by_user_id | uuid | |

AI output is a **proposal**: it only becomes Days/Stops when the user applies it. A feasibility issue in `proposal` looks like `{severity, day_id, stop_id, code: "drive_time_exceeded" | "closed" | "weather" | "budget", message}`.

### TripTemplate (`trip_templates`)

A private, frozen copy of a trip's plan owned by one user (migration 0067). Not a synced table: managed through the REST API only (`/api/templates`), online to create, the list is cached on the device.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | server-generated |
| owner_user_id | uuid | FK users, cascade (deleted with the user), indexed; every query is scoped to it, other users get 404 |
| title | text (max 200) | CHECK `title_length` 1..200 |
| description | text, nullable (max 2000) | CHECK `description_length` |
| travel_style | enum | `road_trip`, `backpacking`, `city_trip` (CHECK `travel_style`); copied from the payload for the list |
| day_count | int | CHECK `>= 0`; number of days in the payload, for the list and the new trip's span |
| schema_version | int | version of the payload schema (currently 1); a payload that no longer validates gives `template_unsupported` (422) on use |
| payload | jsonb | `TripSnapshot` v1 (`trips/snapshot_schemas.py`, extra keys forbidden, validated on write and read, max 1 MB checked on write): trip fields, places by local key (provider id `external_ref` plus values for shared-cache places, values only for user places), stays, days, stops, lodgings, packing items and wishlist items; no source ids, user ids, positions or timestamps |
| source_trip_id | uuid, nullable | FK trips, `ON DELETE SET NULL`; a hint only, null for templates saved from a share page; never sent to clients |

Also `created_at` and `updated_at`; no `version` or `deleted_at` (delete is a hard delete). At most 100 per user (`template_limit_reached`, counted under a lock on the user's row). The payload follows the member or the public profile (see Decisions): no members, bookings, expenses, journal, photos, tracks, polls, absences, private notes or private packing items; the public profile also has no notes and no packing items. Fuel settings are only in member payloads, camper dimensions in both, the wishlist in public payloads only with the share link's `include_wishlist`.

### Poll
Group vote on candidate stops for a trip, optionally for one day. Online only (not in the sync registry); the status is `open` or `closed` (CHECK).

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| trip_id | uuid | FK trips, ON DELETE CASCADE; indexed |
| day_id | uuid, nullable | FK days, ON DELETE SET NULL; the poll is kept without a day when its day is deleted |
| created_by_user_id | uuid, nullable | FK users, ON DELETE SET NULL; the poll is kept when its creator is removed |
| question | text | |
| status | text | `open` or `closed`, default `open` (CHECK) |
| created_at, updated_at | timestamptz | |

### PollOption
A candidate place of a poll. Deleted with its poll.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| poll_id | uuid | FK polls, ON DELETE CASCADE; indexed; unique with `id` (target of the vote's composite FK) |
| place_id | uuid | FK places; indexed |
| position | integer | 0-based order the options were entered in, default 0; options created together share `created_at`. Migration 0023 added it and backfilled it per poll by `(created_at, id)`. Options are returned in this order |
| created_at, updated_at | timestamptz | |

### PollVote
One user's vote in a poll. Voting again replaces the vote.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | |
| poll_id | uuid | FK polls, ON DELETE CASCADE |
| user_id | uuid | FK users, ON DELETE CASCADE |
| option_id | uuid | composite FK `(option_id, poll_id)` to `poll_options (id, poll_id)`, ON DELETE CASCADE: a vote can only name an option of its own poll |
| created_at, updated_at | timestamptz | |

Unique `(poll_id, user_id)`: one vote per user per poll. Closing a poll can add the winning option's place as a stop on a day (see `polls/service.py`).

### PublicHoliday cache (`holiday_fetches`, `public_holidays`)

Public holidays per country and year, cached for the per-day holiday display (migration 0058). Not trip data: no trip or user FK, never synced.

`holiday_fetches`: one row per country and year that was fetched.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | PK |
| country | char(2) | ISO 3166-1 alpha-2 |
| year | integer | |
| fetched_at | timestamptz | when the year was last fetched |

Unique `(country, year)` (`uq_holiday_fetches_country_year`).

`public_holidays`: the holidays a fetch returned.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | PK |
| country | char(2) | |
| year | integer | |
| date | date | |
| local_name | varchar(120) | local name from the source |
| name | varchar(120) | name from the source |

Unique `(country, date, local_name)` (`uq_public_holidays_country_date_local_name`), so two holidays on one day with different names both fit; index `ix_public_holidays_country_date` on `(country, date)`.

### Low-emission zone cache (`low_emission_zones`, `lez_area_fetches`)

Low-emission zones and limited-traffic zones from OSM, cached per 1-degree cell (migration 0068; models in `pois/models.py`). Not trip data: no trip or user FK, never synced.

`low_emission_zones`:

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | PK |
| osm_ref | varchar(64) | `osm:relation/<id>` or `osm:way/<id>`; unique (`uq_low_emission_zones_osm_ref`) |
| kind | varchar(20) | CHECK `ck_low_emission_zones_kind`: `low_emission_zone`, `limited_traffic` |
| name | varchar(200), nullable | |
| country_code | varchar(2) | |
| website | varchar(500), nullable | |
| geom | geography(MultiPolygon, 4326) | GIST index `ix_low_emission_zones_geom` |
| fetched_at | timestamptz | |

`lez_area_fetches`: the fetch ledger.

| Field | Type | Notes |
| --- | --- | --- |
| cell | varchar(16) | PK; `lon:lat` of the cell's south-west corner |
| fetched_at | timestamptz | |
| failed | boolean | default false; a failed fetch is a negative cache entry |

### Visited cache (`visited_cache`)

One computed Where I've been result per user (migration 0072; model in `visited/models.py`). Not trip data: no sync columns, never synced, exported or sent to AI.

| Field | Type | Notes |
| --- | --- | --- |
| user_id | uuid | PK, FK users ON DELETE CASCADE |
| fingerprint | text | the inputs the payload was computed from: today, my switches and counted trips, per table row count, summed `version` and max `updated_at` |
| payload | JSONB | the `/api/me/visited` result (stats, years, countries, places, trips) |
| computed_at | timestamptz | |

`GET /api/me/visited` returns the stored payload while the fingerprint matches, and otherwise recomputes and upserts the row. The device keeps its own copy in Dexie meta (`visited`) for offline reading.

### Calendar accounts (`calendar_accounts`, `calendar_oauth_states`, `trip_calendar_links`, `calendar_event_map`)

Two-way calendar sync (migrations 0077, 0078 and 0079; models in `calendar_sync/models.py`). None of these tables has sync columns; they are never synced, exported or sent to AI. Secrets are stored only as `SecretCipher` tokens (`v1:...`).

`calendar_accounts`: one connected calendar per user.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | PK |
| user_id | uuid | FK users ON DELETE CASCADE, unique (one account per user) |
| provider | varchar(16) | CHECK `google` or `caldav` |
| credentials_encrypted | text | SecretCipher token: Google refresh/access token + expiry, or the CalDAV password |
| hint | text | display only (account email or `user@host`), never secret |
| caldav_url, caldav_username | text | null for google |
| status | varchar(24) | CHECK `active`, `reconnect_needed`, `disconnecting`; default `active` |
| next_allowed_at | timestamptz | rate-limit/backoff, null = allowed now |
| failure_count | integer | default 0 |
| created_at, updated_at | timestamptz | |

`calendar_oauth_states`: one OAuth connect attempt, valid 10 minutes.

| Field | Type | Notes |
| --- | --- | --- |
| state_hash | varchar(64) | PK; SHA-256 hex of the `state` value |
| user_id | uuid | FK users ON DELETE CASCADE, indexed |
| session_hash | varchar(64) | SHA-256 of the session cookie that started the flow (binding) |
| code_verifier_encrypted | text | SecretCipher token of the PKCE verifier |
| created_at, expires_at | timestamptz | |
| used_at | timestamptz | set when the callback consumed the state |

`trip_calendar_links`: the external calendar one member pushes one trip to (migration 0078; models in `calendar_sync/models.py`). Not synced, online only, never exported or sent to AI; it holds no event content.
Since migration 0084 it also stores why the jobs cannot sync it: `error_code` (`calendar_gone` or `provider_error`, CHECK), `failure_count` and `next_allowed_at` (no provider call before it; a clean push clears all three); only `error_code` leaves the server.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | PK |
| trip_id | uuid | FK trips ON DELETE CASCADE; unique together with `user_id` (one link per member and trip) |
| user_id | uuid | FK users ON DELETE CASCADE, indexed |
| account_id | uuid | FK calendar_accounts ON DELETE CASCADE, indexed |
| calendar_id | text | provider calendar id (Google) or CalDAV calendar URL |
| calendar_name | text | display only, nullable |
| status | varchar(24) | CHECK `active` or `removing`; default `active` |
| sync_token | text | Google syncToken or CalDAV ctag; null = no change feed yet |
| last_pushed_at, last_pulled_at | timestamptz | null = never |
| created_at, updated_at | timestamptz | |

`calendar_event_map`: one row per event Rumbo created in a linked calendar (migration 0079; models in `calendar_sync/models.py`). It is the echo guard, the store for notes and the queue of pending removals. Not synced, never exported or sent to AI; it holds hashes and times, no event content.

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid | PK |
| link_id | uuid | FK trip_calendar_links ON DELETE CASCADE; unique together with `rumbo_id` (two members syncing one trip each have their own rows) |
| subject_kind | varchar(16) | CHECK `day`, `stop`, `booking`, `lodging_in` or `lodging_out` (the mapping's `SubjectKind`) |
| subject_id | uuid | the subject's id, no FK so a deleted subject's event can still be removed remotely |
| rumbo_id | text | stable `<subject_kind>:<subject_id>` (`DesiredEvent.rumbo_id`) |
| remote_id | text | Google event id or CalDAV href |
| remote_etag | text | last seen ETag, nullable |
| content_hash | varchar(64) | hash of the last pushed payload (`DesiredEvent.content_hash`) |
| pushed_version | integer | subject's sync version at the last push, nullable |
| pushed_start, pushed_end | timestamptz | last pushed times, nullable |
| pushed_tz | text | zone name of the last push, nullable |
| state | varchar(16) | CHECK `synced`, `pending_removal` or `delete_remote`; default `synced`; index (`link_id`, `state`) |
| note_code | varchar(24) | nullable CHECK `readonly_reverted`, `other_date_reverted` or `viewer_reverted` |
| note_at | timestamptz | when the note was set, nullable |
| created_at, updated_at | timestamptz | |

State machine: a new event is `synced`. When its subject disappears from the desired set the row becomes `pending_removal`; the next push either deletes the remote event and then the row, or returns it to `synced` if the subject came back. `delete_remote` marks rows whose remote event must be removed while link removal or disconnect cleanup is queued; the row is deleted after the remote delete. Deleting the link cascades its rows.

## Offline and sync

- The client keeps the user's trips (Trip, Day, Stop, Place, RouteLeg, Booking, Expense) in Dexie, using the same shapes.
- Pull: `GET /sync?since=<cursor>` returns all rows changed since the cursor, deleted ones included.
- Push: the client sends its changed rows with the `version` it last saw. The server rejects stale versions (409) and the client re-pulls. Conflicts are resolved per row, last writer wins after the user is warned.
- ExpenseShare and Settlement sync like Expense.
- Dead optional links: a pushed `expenses.day_id`/`booking_id`, `bookings.stop_id` or `lodgings.booking_id` that points at a deleted row of the same trip is stored as null (as `days.lodging_id` is); unknown ids and rows of other trips are rejected, and the REST API still rejects deleted ones.
- A rejected create that holds something the user wrote stays in the client outbox (marked `refused`, never retried, local row removed) until the user discards it; signing out wipes it with everything else.
- Not synced: InboundEmail, Poll, PollOption, PollVote, PlannerRun, UserAiSettings, UserAiProviderConfig, AiUsage, ChatSession, ChatMessage (online-only or secret).
- TransportStatus syncs read-only (last known status stays visible offline); the sync registry entry is not added yet.
- ChecklistItem syncs like Expense (synced row, editors write, viewers read). A client only says checked or not through `checked_at` (null = unchecked, any value = checked): the server stamps the time and records the caller as `checked_by_user_id` (also ignored when sent). Removing a member clears their `assignee_user_id` on all the trip's items, soft-deleted ones included, and bumps `version`.
- WishlistItem syncs like ChecklistItem: the server places each row at its `position` and shifts the others; members of live trips read, editors and owners write, viewers are rejected per row. Places of live wishlist items reach the trip's members with the items (full and delta pulls); a soft-deleted trip's items are not sent. The import (review, geocoding, commit) is online only; the items it saves then sync like any other row.
- Notification and PushSubscription are online only (never in the sync registry). CalendarFeed is online only too.
- JournalEntry is a synced row (editors write, viewers read; registered in the sync registry; the author is set by the server on create and never changed, pull visibility goes via day -> trip, text is trimmed and capped at 20000 chars). JournalPhoto and TripTrack are online only.

## Not in the MVP

A public template gallery or marketplace (private templates and Duplicate are built, see Decisions), live transport status for flights and for countries outside DE/CH (no free API for flights; DE/CH train status is built, see Decisions).

## Open questions

- Wishlist import quota (rumbo-11y.185): each coordinate item of a KML commit counts against the per-user daily place quota (200), so a file with more than 200 located rows cannot be committed in one go (429 `place_quota`). Undecided: raise or separate the import quota, cap the preview at 200 coordinate rows, or commit in batches.

## Decisions

- **Transport status provider (2026-11-11):** official free-key APIs only: DB Timetables (DB API Marketplace) for Germany and opentransportdata.swiss (OJP) for Switzerland, keys in the root `.env`, feature off without them. Flights stay out (no free API).

- **Days (2026-11-08):** own table (overnight stop, notes, day budget).
- **Sync conflicts (2026-11-08):** last writer wins per row, after warning the user.
- **Place cache (2026-11-08):** shared across all users.
- **Raw email retention (2026-11-08):** deleted after 30 days.
- **Split currency (2026-11-08):** shares are always in the trip currency.
- **Calendar subscriptions (2026-11-25):** one read-only feed per member and trip; only the SHA-256 of the token is stored, shown once; rotate and revoke replace it, removal or leaving revokes it; the feed uses an allowlist of columns (no codes, prices, travellers, attachments, notes, journal, private items, AI data).
- **Trip origin in share links (2026-11-25):** `include_origin` is an owner opt-in per link, default off; the origin is always in GPX and .ics downloads.
- **Wishlist in share-link copies (2026-11-28, epic `rumbo-ytz`):** `include_wishlist` is an owner opt-in per link, default off (existing links off); the copy takes the live items, the public view never has them. Settles the wishlist question of rumbo-ypp.
- **Trip templates and duplicate (2026-11-26, per-field rule 2026-12-07, epic `rumbo-8ar`):** a template is a private `trip_templates` row with a versioned `TripSnapshot` payload; Duplicate, template use and share-link copy share one clone service. Member profile: itinerary, notes, lodgings, shared packing items, camper dimensions, fuel settings, wishlist; public profile: itinerary without notes or packing items, camper dimensions, wishlist and origin only with the link's opt-ins, no fuel settings. Never copied: members, bookings, expenses, journal, photos, tracks, polls, absences, private notes, private packing items. Full rules in `HANDOFF.md`.
