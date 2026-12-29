# Rumbo AI flow (MVP draft)

_Status: approved, 2026-11-08._

Providers (like Shipir): three clients behind one `LlmClient` interface in `backend/src/rumbo/integrations/llm/`. Features use it through `planner/`, `bookings/` and `assistant/`, never an SDK directly.

| Provider | Client | Default base URL / model |
| --- | --- | --- |
| Anthropic (native) | official `anthropic` SDK (pinned <1: 1.x uses httpx2, which can't take the SSRF-safe httpx client) | `claude-opus-5-5` |
| OpenAI-compatible | official `openai` SDK with `base_url` (OpenAI, OpenRouter, NVIDIA, Ollama, ...) | user sets base URL and model |
| Google Gemini (native) | `google-genai` SDK | user sets model |

Every provider must support tool calling and JSON-schema output; output is always validated with Pydantic, whatever the provider. Anthropic-only extras (prompt caching, refusal fallback, effort) are used when Anthropic is active and skipped otherwise.

**AI is opt-in and bring-your-own-key.** Only users who add their own API key get AI features. Rumbo itself has no AI bill. Modeled on Shipir's AI settings, but the keys belong to the user instead of an admin.

## Access: user API key

| Without a key | With a key |
| --- | --- |
| Manual planning, map, routing, budget, splits, offline | everything on the left, plus: |
| Feasibility checks (pure code) with plain warnings | AI wording and fix suggestions for the warnings |
| Manual booking entry | Email import (forwarding address is only shown with a key) |
| | Itinerary drafts and repair rounds |
| | AI chat (see 5.) |

Rules (taken from Shipir's `ai/settings`):

- **Settings page `/settings/ai`:** one config per provider (base URL, model, API key), and the user picks the active provider, as in Shipir. Saving runs a connection check (one cheap request), then stores it. Status: `not_set`, `valid`, `invalid` (provider rejected it later, e.g. revoked or out of credit).
- **The user picks the model** per provider (defaults above). Rumbo shows a hint that drafts need a strong model.
- **Base URL safety:** the server calls a user-given URL, so it must be `https`, and private/loopback addresses are blocked (SSRF) unless the host admin allows them via `RUMBO_AI_ALLOW_PRIVATE_URLS` (e.g. a local Ollama on the same server). With that flag set, plain `http` is also accepted, but only when every resolved address is private/loopback (e.g. `http://localhost:11434`); `http` to a public host, or `http` without the flag, is rejected. The check runs at save time and again on every request against the pinned IP, so a hostname cannot flip to a public address in between. Link-local and cloud-metadata addresses (169.254.0.0/16, fe80::/10, including their IPv4-mapped, NAT64, IPv4-compatible `::/96` and SIIT `::ffff:0:0:0/96` forms) stay blocked for `http` and `https` even with the flag, and so does `100.100.100.200` (Alibaba Cloud metadata); private, loopback and CGNAT targets stay allowed for both. Note that the private-range allowance covers CGNAT `100.64.0.0/10` too, so with the flag set an `http` base URL on a Tailscale address (e.g. `http://100.64.0.7:11434`) is accepted; that is intended, and it is also why the metadata address above is blocked explicitly. The same applies to `https` base URLs (e.g. `https://169.254.169.254` is rejected with the flag set).
- **Encrypted at rest** with AES-GCM (`cryptography`), master key from the `RUMBO_SECRET_KEY` env var, in `common/crypto.py` (Shipir's `SecretCipher`). Only a hint (`sk-ant-…a1b2`) is ever returned to the client; the key is never logged, never synced to the device, never in error messages.
- **One key per user, used only for that user's requests.** In a shared trip, an AI action runs on the key of the member who starts it; other members don't need a key to see the result.
- **Remove key** deletes the ciphertext at once; AI features switch off. Pending runs fail cleanly.
- The backend checks the key status before every AI endpoint (`require_ai` dependency): no key → `403 AI_KEY_REQUIRED`, which the UI turns into "Add your API key in settings".
- On `401` from Anthropic the key is set to `invalid` and the user is told; on `429`/credit errors the run fails with a clear message, no retries storm.
- The user sees their own usage (tokens per feature, last 30 days) on the settings page, since it's their bill.

## Principles

1. **Code decides facts, the model proposes.** Drive times, opening hours, distances and budgets are computed by our code (OpenRouteService, OSM data, the Expense tables). The model never invents a drive time.
2. **Workflows, not agents.** Each AI feature is a fixed pipeline our code controls. No open-ended agent loop.
3. **Structured output only.** Every call returns JSON validated against a Pydantic schema (`client.messages.parse()` / `output_config.format`). Invalid output is retried once, then the run fails visibly.
4. **Everything is a proposal.** Results go into `PlannerRun.proposal` or `InboundEmail.extracted`; the user applies or confirms. Nothing the model returns writes Days, Stops or Bookings by itself.
5. **Untrusted input stays data.** Email bodies and user prompts are passed as clearly delimited content; the model gets no tools in these calls, so injected instructions can't trigger actions.
6. **Public holidays are stored facts in the prompt.** Drafts, reflow, Fix this day and packing suggestions get the cached public holidays inside the trip dates (date, country, local and English name; per day country, else the destination's; the closed check's PH flags use the same rule via `holidays.service.destination_country`) inside the untrusted blocks, read from the DB only (a prompt never triggers a fetch). Prompts call the list authoritative; names have control and line-separator characters stripped.

## Model and settings

| Use | Model | Effort | Notes |
| --- | --- | --- | --- |
| Itinerary draft | user's model (default `claude-opus-5-5`) | `medium` (Anthropic; set explicitly) | streamed, `max_tokens` ~32k |
| Repair round (after feasibility issues) | same | `medium` | same conversation, append-only |
| Feasibility explanations / fix suggestions | same | `low` | short output |
| Email booking extraction | same | `low` | no tools; up to 3 PDFs are sent as native document parts |

Anthropic specifics:
- Thinking is adaptive (on by default on Opus 5.5; it can't be turned off, effort is the control).
- **Refusal fallback** enabled on every call (`fallbacks: "default"` with the `server-side-fallback-2026-07-01` beta); `stop_reason` is checked before reading content.
- **Prompt caching:** the system prompt and schema are static and come first; trip data and the user's request come after the cache breakpoint.

All providers: the system prompt and tool list are the same; provider differences stay inside the client.

## 1. Itinerary draft

Input: the user's request ("10 days Portugal by van, low budget, start Lisbon"), plus trip settings (travel style, vehicle, max drive time per day, daily budget, dates).

```
user request + trip settings
   │
   ▼
[LLM] draft ──► DraftProposal (days → stops with name, kind, rough location hint, duration, why)
   │
   ▼
[code] resolve places ──► match each stop via MapTiler geocoding, biased to the region and the previous stop
   │                     unresolved stops are flagged, not guessed
   ▼
[code] compute legs ────► OpenRouteService (vehicle profile), tolls per country
   │
   ▼
[code] feasibility checks ─► list of issues (see 2.)
   │
   ├─ no blocking issues ──► PlannerRun.status = proposed
   │
   └─ blocking issues ─────► [LLM] repair round: same conversation, issues appended as JSON
                              max 1 round, then re-run steps 2–4 and propose with remaining issues shown
```

The UI shows the draft on the map with issues inline; the user applies all of it, or day by day.

**Run lifecycle and limits (built 2026-11-09):** statuses `running`, `proposed`, `applied`, `discarded`, `failed`. A draft needs the caller's own key; the daily draft limit is checked before the run is created and the repair round shares that count. At most 2 running drafts per user and trip (409). Caps per draft: 80 geocode and 120 route calls. Unresolved stops are flagged and block applying their day (422); other days can be applied one by one. Apply is atomic, appends the days after the existing ones and routes legs after the commit; applying or discarding twice returns 409. Discarding while `running` wins and the pipeline's result is dropped.

**DraftProposal schema (simplified):**

```python
class DraftStop(BaseModel):
    name: str
    kind: Literal["sight", "food", "sleep", "fuel", "charging", "transport", "other"]
    location_hint: str          # "Praia da Ursa, Sintra" — used for geocoding only
    duration_minutes: int
    reason: str                 # one sentence, shown to the user

class DraftDay(BaseModel):
    title: str
    stops: list[DraftStop]      # the last stop of a day is where you sleep

class DraftProposal(BaseModel):
    days: list[DraftDay]
    assumptions: list[str]      # e.g. "assumed campsites over wild camping"
```

## 1a. Place checks (plausibility)

The model names places by a hint ("Cafe Central, Vienna"); the geocoder can return a namesake elsewhere. `planner/plausibility.py` is pure code (no DB, no I/O) and judges the one place the geocoder picked for a hint. It runs for every stop and stay of a draft, a reflow and Fix this day (`draft.py`), and for every lodging search. Nothing is blocked: a flagged place stays in the proposal, marked, and the user decides.

| Rule | Threshold (named constant) | Result |
| --- | --- | --- |
| City trip: far from the destination | > 30 km (`CITY_TRIP_MAX_OUTSIDE_KM`) outside the destination's geocoder bbox (the point's distance when the destination has no bbox) | `too_far` |
| Road trip or backpacking: far from the previous place | > 800 km (`JOURNEY_MAX_FROM_PREVIOUS_KM`) from the previous accepted place; the first place is measured from the destination | `too_far` |
| Name mismatch | no hint token in the result name; tokens are NFKC-folded, casefolded, diacritics stripped, at least 3 characters (`MIN_TOKEN_LENGTH`); a hint without such a token cannot be judged and matches | `name_mismatch` |

Distance wins over the name when both apply. Lodgings are judged as a city trip against their stay's area (within 30 km of its bbox), whatever the trip style.

**Alternatives.** A flagged place carries up to 5 other results (`MAX_ALTERNATIVES`) of the same geocoder answer, never the chosen one; they are stored as places so the user can re-pick one. `PATCH /api/trips/{id}/planner-runs/{run}/pick-place` (editor) swaps the flagged stop, stay or lodging for one of its stored alternatives only (422 for any other place id), clears the flag and changes nothing else. It needs a `proposed` run (409 otherwise). Apply is not blocked by a flag. The UI shows a 'Check this place' badge with the reason and the alternatives (`PlaceCheck.tsx`).

## 1b. Import a plan

Editors can turn an itinerary they already have (a pasted text, a blog post, a note, or one .txt, .md or text PDF) into a reviewable proposal. `POST /api/trips/{id}/planner-runs/import` takes JSON `{text}` or a multipart `file`; it needs the caller's own valid key and is online only.

```
text (pasted, or a file read by planner/file_text.py)
   │  limits: 60 000 characters; file 4 MB; PDF 40 pages; a PDF without
   │  selectable text (scans) or encrypted is refused, no OCR
   ▼
[code] import_job ──► run kind 'import' (running); daily limit RUMBO_AI_LIMIT_IMPORT (default 20) reserved
   │                  at most 2 running imports per user and trip (409 beyond)
   ▼
[LLM] read the text ──► LlmImport (stays with nights, days, stops, lodgings), in <untrusted> tags
   │                    invalid output is retried once, then the run fails with a safe code
   ▼
[code] resolve places + plausibility checks + feasibility checks  (the draft pipeline, unchanged)
   │
   ▼
PlannerRun.status = proposed ──► review as a draft; Apply appends the days after the existing ones
```

- **Untrusted input:** the text reaches the model only inside `<untrusted>` tags, and only as data. The model's output is validated against `LlmImport` (stay, day and stop caps: 30 stays, 60 days, 30 stops per day); unknown fields such as an invented `place_id` are ignored.
- **No repair round:** unlike a draft (one repair round for blocking issues), an import says what the text says; its issues are shown, not repaired. `repair_rounds` is 0.
- **Nothing is written** until Apply, which uses the draft apply path (atomic, legs routed after the commit).
- **Errors** keep stable codes: `import_text_empty`, `import_text_too_long`, `import_file_unsupported` (415), `import_file_too_large` (413), `import_pdf_encrypted`, `import_pdf_invalid`, `import_pdf_no_text`, `import_pdf_too_many_pages` (422). The daily limit is returned as `AI_DAILY_LIMIT` (429). Uploads also count against the per-user `RUMBO_UPLOAD_RATE_LIMIT`.
- **Where to?:** 'Import a plan' creates the trip first (syncing it to the server, so the import has a trip to append to) and opens the import sheet on it. The trip menu's 'Import a plan' (editors) opens the same sheet.

## 2. Feasibility checks

Pure code in `planner/feasibility.py`, deterministic and unit-tested. Runs after every draft, on demand, and when the user edits a day.

| Code | Check | Source |
| --- | --- | --- |
| `drive_time_exceeded` | sum of drive legs per day > `max_drive_minutes_per_day` | RouteLeg |
| `day_overfull` | stops + legs don't fit between 08:00 and 22:00 | Stop durations + RouteLeg |
| `closed` | place may be closed on that date/time (warning) | `Place.opening_hours` |
| `closes_during_visit` | timed stop open on arrival whose visit (arrival + duration, else planned departure) runs past the closing time of the open interval (warning) | `Place.opening_hours`, stop times |
| `closed_all_day` | untimed stop on a dated day when its hours are closed all day, PH rules on the stored holidays (warning) | `Place.opening_hours` + stored holidays |
| `no_overnight` | day has no sleep stop | Day / Stop |
| `ev_range` | leg longer than `ev_range_km` without a charging stop | RouteLeg + Trip |
| `budget` | planned costs for a day exceed `daily_budget` | price hints (same currency only) + Bookings + Expenses, converted via `budget/fx` into `daily_budget_currency`. A priced booking counts once, on its start day (own time zone); an expense on its `day_id`, else `spent_on`; a booking with a linked expense is skipped (no double count); a cost without a usable rate is skipped |
| `unresolved_place` | stop could not be matched to a real place | resolve step |
| `weather` | forecast for the day at its overnight (else last) stop: rain >= 20 mm, or >= 80 % chance with >= 10 mm, gusts >= 75 km/h, max temp >= 38 C | Open-Meteo (`integrations/weather`) |
| `driving_after_dark` | a drive leg arrives at least 1 min after sunset at its end stop (arrival = end stop `planned_arrival`, else from stop `planned_departure` + leg duration, compared as instants across zones; none for city trips, walking legs, the origin back leg, polar day; polar night always warns) | Stop times + RouteLeg + `Place` position/zone + `planner/sun.py` |

Repair hints: `closes_during_visit` and `closed_all_day` are warnings, not blocking errors, but they are in `draft.REPAIR_CODES`, so a draft's one repair round runs for them. Drafts and Fix this day add the short opening-hours instruction (`prompts.opening_hours_hint`) to their turn when one of the codes is present, and reflow does the same in its first turn. `closed` is in the same set, so a stop that is closed on arrival is repaired too (it is a warning, so only the code triggers the round).

Opening-hours wording: the hours are OpenStreetMap data and often old, so `closed`, `closed_all_day` and `closes_during_visit` are warnings, their messages (server and en/de/es/fr catalogs) say the place *may* be closed according to OpenStreetMap, and the suggested fix includes checking with the place. `closes_during_visit` also names the stop and the closing time. The AI wording prompt (`wording.SYSTEM_PROMPT`) requires keeping the uncertainty and the source, and forbids telling the traveller to move or remove the stop.

A stop whose `hours_confirmed_for` equals the date of its day was confirmed open by a member: the three opening-hours checks skip it, and reflow, the fix suggestion and the chat's `get_day` mark it `confirmed_open: true` (a flag only, no free text) with the rule not to move, drop or replace it because of its hours.

`opens_later` is no feasibility code and never a server issue. It is a device-only info note, 'Opens at 10:00' under the day's warnings in the day view (`frontend/src/features/trips/hours/opensLater.ts`, `OpensLaterHint.tsx`), computed on the device from the stored hours. It is never sent to the server or AI, never a warning, and never part of the issues, the repair round or Fix this day.

`weather` is a pure check over forecasts passed in (thresholds are named constants in `feasibility.py`). `planner/service.py` fetches Open-Meteo forecasts only for trip days within today..today+14 (UTC date, one day short of the provider's 16 so western time zones stay inside), one request per distinct location, at most 5 locations per trip, each retried once at most; a provider error (not a timeout or rate limit) is retried once without the last day, then skips the check silently (logged without details). Only `GET /feasibility`, `POST /feasibility/explain` and `GET /api/trips/{id}/weather` (daily summaries) include weather; the draft pipeline, reflow, the schedule endpoint and the assistant's `run_feasibility` tool run without forecasts, so they never report weather.

The LLM is used only to turn issues into a short, human message and to propose a fix. Two steps, both viewer/editor-scoped to the caller's own key:

- **Wording** (`POST /api/trips/{id}/feasibility/explain`, viewer role plus the caller's own key, daily limit `RUMBO_AI_LIMIT_FEASIBILITY_TEXT`, default 100): a rephrased message and a one-line suggestion as TEXT. Guard: a wording with a number that does not appear in the plain message is dropped (the issue keeps its plain text). Any AI problem returns the plain issues with `ai: false` and a `fallback_reason`.
- **Fix proposal** (`POST /api/trips/{id}/feasibility/fix` `{code, day_id, stop_id}`, editor role plus the caller's own key, same daily limit and `feasibility_text` usage): for one current warning the model returns a few ops (`move` a stop to a day/position, or `remove` a stop; at most 5) that address days and stops by index into a snapshot we send inside `<untrusted>`. Code maps the indexes to live ids (unknown index, unknown day, duplicate stop or no op = invalid output, retried once, then 502 and no run). The result is a `PlannerRun` of kind `feasibility`, created directly in `proposed` (so no run is ever `running`; an unapplied feasibility proposal older than 7 days (`PROPOSAL_RETENTION_DAYS`) is discarded by the `stale_planner_runs` job) with `FeasibilityProposal`: the ops with stop names and day labels for display, plus the versions of every involved day and its live stops. Nothing is written yet. The generic `POST /planner-runs` still rejects `kind=feasibility`.
- **Apply** goes through the normal `POST /planner-runs/{id}/apply` (editor): the stored proposal is validated again (422 if invalid), then 409 if any involved day or any live stop of those days changed (version or membership) since the suggestion; otherwise the ops run through the itinerary services in ONE transaction, legs are routed after the commit, and the run becomes `applied`. The UI shows the ops as plain text with "Apply fix" / "Discard"; the user always confirms.

## 3. Reflow

When a stop is moved or removed, code recomputes legs, times and feasibility for the affected days. **No LLM call.** The user can ask "fix this day", which runs the repair round for that day only.

## 4. Email booking extraction

```
IMAP poll (worker) ──► InboundEmail (raw stored, status pending)
   │
   ▼
[code] pre-filter: sender/subject heuristics, size limit, strip HTML to text, collect up to 3 valid PDFs (4 MB each, 8 MB total)
   │
   ▼
[LLM] extract ──► ExtractionResult { is_booking: bool, bookings: [BookingDraft], confidence }
   │
   ▼
[code] validate per booking type (Pydantic), resolve places, match to a trip by date range
   │
   ▼
InboundEmail.status = needs_review ──► user confirms ──► Booking (source = email)
```

- Not a booking (newsletter, spam) → `ignored`, no notification.
- The prompt says the email is untrusted data to extract from; there are no tools, so instructions inside the email can't do anything beyond shaping the JSON, and that JSON is reviewed by the user.
- Legs: the prompt asks for one item per flight leg (each flight number is its own item, so a connection is two items).
- Ticket total: when one total covers several bookings, the prompt asks for it on the first of them only, with price and currency null on the others; prices the document states per booking stay on their booking. The model may still repeat it, and stored drafts keep the same shape, so the review client handles repeated totals too. Both rules apply to emails and files.

As built (rumbo-2m3):

- Dedupe: one row per user and Message-ID (`sha256` key when there is none or it is too long); a repeated mail is a no-op.
- Extraction is a separate `booking_extraction` job (every minute, up to 10 due rows per run), each row in its own transaction. Provider errors and invalid output retry with backoff (`next_attempt_at`) and fail after `MAX_ATTEMPTS` = 3. A daily AI limit only defers (1 h) until the mail is 2 days old, then fails.
- Failed rows keep a fixed `error` code (list in `docs/DATA_MODEL.md`).
- The trip is set only when exactly one of the user's owner/editor trips covers the start date; otherwise it stays unset.
- Review actions: confirm (per draft, with trip and edited fields), dismiss (per draft), ignore (whole mail; not from `parsed`), retry (`failed` only).
- Raw mail is purged `INBOUND_MAIL_RETENTION_DAYS` (default 30) after storage by `inbound_mail_purge`, which also sweeps stored blobs no row references.
- PDFs: up to `MAX_PDF_DOCUMENTS` (3) attachments that start with `%PDF-` and fit `MAX_PDF_BYTES` (4 MB) / `MAX_PDF_TOTAL_BYTES` (8 MB) go to the model as `DocumentPart`s (Anthropic document block, OpenAI-compatible `file` part, Gemini inline data); they are never parsed in code and the prompt marks their content as data. Other PDFs are only named. A PDF-only mail with no sendable PDF fails with `no_readable_content`; otherwise it goes to `needs_review`. OpenAI-compatible servers without file input reject the request (`ai_provider_error`).

File import (rumbo-3br): the same pipeline for an uploaded file (`InboundEmail.kind = 'file'`, bytes stored encrypted like a raw mail, bound to row and key; the file name and upload date are the only metadata).

- The type comes from the content, not the name: `.pkpass` and `.ics` are parsed in code (`file_parsers`, no LLM, no AI key needed) into drafts; a PDF (starts with `%PDF-`, at most 4 MB) goes to the model as exactly one `DocumentPart`; JPEG, PNG and WebP are decoded and re-encoded with Pillow (EXIF and GPS dropped, orientation applied, longest edge at most 2000 px, more than 25 megapixels refused as a decompression bomb) and sent as one `ImagePart`. Anything else, a broken image or a bomb fails with `file_unreadable`, before any LLM call.
- The prompt is the email prompt plus a note that the attachment is untrusted data; no tools. Same `extraction` metering and daily limit, same validation, place resolution and retry rules (invalid output retried once, then `extraction_invalid_output`).
- A model without image input fails with `image_input_unsupported` (no retry); no AI key for a PDF or image ends `ai_key_required`. A PDF or image in which the model finds no booking ends `failed` with `no_booking_found` (not `ignored`, so the card stays visible with a message): the stored import file is deleted at once (key cleared and committed first, blob best effort, quota freed) and no Retry is offered, as for `file_unreadable`. Emails with no booking stay `ignored`.
- The trip: a trip chosen at upload (stored as `extracted.trip_id` while pending, honoured only if the user is still owner or editor) wins over date matching; otherwise the single-trip date match applies.
- No `booking_imported` notification for files: the user is on the import screen.
- One extraction per file: the upload runs `extract_file` right after its response and sets `next_attempt_at` ahead (the in-flight window); the 60 s job only picks the row once that time is due, so a lost inline run is recovered and the same file is never extracted twice at once (the `pending`-guarded write stays).

## 5. AI chat

An assistant panel inside a trip, like Shipir's AI chat: "Add a beach day after Porto", "Where can I charge near Évora?", "How much did we spend on fuel?".

- **Tool use, run by our code** (manual loop or the SDK's tool runner), tools are thin adapters over existing services, scoped to the current trip and the user's role in it:
  - read: `get_trip`, `get_day`, `search_places` (OSM/POIs near a point or route), `get_route_leg`, `get_budget_summary`, `run_feasibility`
  - write proposals: `propose_changes` (add/move/remove stops, change day titles), `propose_expense` (confirm creates the expense through the budget service; payer and split members must belong to the trip)
- **Writes need an explicit Confirm** in the chat, exactly as in Shipir: the model only creates a proposal card; nothing is saved until the user taps Confirm. Viewers of a trip get read tools only.
- **No tools outside the trip:** no web, no email, no other trips, no settings, no raw SQL. Emails stay out of the chat entirely (prompt injection risk).
- **Sessions are per user and per trip, owner-only** (`ChatSession`, `ChatMessage`), deleted with the trip and after 90 days.
- Streamed responses; context is the trip summary plus the current view (open day or stop), like Shipir's `ViewContext`.
- Model: the user's active provider and model (Anthropic: effort `low` for chat turns, prompt-cached system prompt + tool list).

## Limits and cost control

- The user pays, so limits only guard against runaway loops and abuse: per user max 30 drafts, 100 extractions and 200 chat messages per day (configurable).
- Every call logs model, input/output/cache tokens and latency (no prompt contents in logs).
- An eval set (≈20 real trip requests, ≈30 real booking emails) is built before tuning prompts or switching models.

## Decisions

- **Model (2026-11-08):** user-chosen per provider, as in Shipir; default `claude-opus-5-5`.
- **Geocoding (2026-11-08):** MapTiler (same provider as tiles).
- **Daily limits (2026-11-08):** 30 drafts / 100 extractions / 200 chat messages per user.
- **Providers (2026-11-08):** Anthropic, OpenAI-compatible and Gemini from the start, like Shipir.
- **Draft button while a proposal is shown (2026-11-10, supersedes the 2026-11-09 disabled-button wording):** 'Draft trip' stays enabled while a proposal is shown. The backend allows at most 2 running drafts per trip (409 beyond), and the existing proposal stays until it is applied or discarded. An empty prompt sends nothing; the prompt field gets focus and says "Describe the trip first.".
