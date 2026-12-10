# Taskpod tasks: open findings (2026-12-08)

All open findings that are still valid after the findings triage of 2026-12-08, in 15 Taskpod tasks grouped by code area. Every bead has a description, acceptance criteria and a `model:` label.

**Run order:** tasks 1-13 and 15 touch separate files and can run side by side. Run task 14 after tasks 5, 11 and 13, because rumbo-3aq.202 rewrites mocks in many e2e specs.

Left out: rumbo-11y.221 (needs a schema decision), rumbo-11y.244 (manual check, label `human`), rumbo-3aq.212 (waits for branch claude/task-1ff66008-r3) and rumbo-11y.252 (waits for PR #75).

---

## Task 1: Security hardening: login nonce, transit adapter, routing cooldown, place rules

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-28d.8 rumbo-28d.1 rumbo-28d.2 rumbo-j9p.43 rumbo-j9p.44`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Backend security findings. Needs Docker for the Testcontainers PostGIS fixture.

- `rumbo-28d.8`: Rotate a login nonce cookie that is not tied to a live link, so a planted nonce can't be reused
- `rumbo-28d.1`: MOTIS transit adapter has no overall request deadline
- `rumbo-28d.2`: TRANSIT_CONTACT URL may carry userinfo and has no length bound
- `rumbo-j9p.43`: compute ignores the unroutable cooldown, so cooled-down pairs use routing slots
- `rumbo-j9p.44`: Place-usage rules differ between stops, bookings/polls and destinations/stays

---

## Task 2: Booking and wishlist imports: memory, cleanup, timeouts, quota and user feedback

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.228 rumbo-11y.227 rumbo-11y.226 rumbo-11y.225 rumbo-11y.232 rumbo-3aq.178`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Backend import pipeline (bookings inbox, file import, wishlist import) plus its upload limit tests. Needs Docker.

- `rumbo-11y.228`: Limit concurrent image decodes for file imports to bound memory
- `rumbo-11y.227`: Close spooled multipart files when the inbox upload parser raises
- `rumbo-11y.226`: Shorten the 45-minute 'Reading...' window for a lost file import run
- `rumbo-11y.225`: Tell the user when a file import's original can't be attached on confirm
- `rumbo-11y.232`: Wishlist import commit burns place quota units when the DB write fails
- `rumbo-3aq.178`: Upload routes of bookings, journal and wishlist have no test for the 1 MiB multipart part limit or the OpenAPI body sync

---

## Task 3: Assistant confirm and undo correctness

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.229 rumbo-11y.220 rumbo-11y.224`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Assistant apply/confirm guard and undo (backend assistant/apply.py, assistant/undo.py; frontend assistant/undo.ts). Needs Docker.

- `rumbo-11y.229`: Confirm does not guard against stored ops dropped by apply.load_ops
- `rumbo-11y.220`: Assistant undo of remove_stop does not restore the stop's relations
- `rumbo-11y.224`: Assistant runUndo is not atomic: a failure midway leaves a partial undo in the outbox

---

## Task 4: Chat travel search and LLM web search fixes with their tests

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.245 rumbo-11y.248 rumbo-11y.251 rumbo-3aq.194 rumbo-3aq.195`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

assistant/travel_search.py, integrations/llm and geocoding/maptiler.py. Needs Docker.

- `rumbo-11y.245`: Reject image and document parts in OpenAI web search requests
- `rumbo-11y.248`: MapTiler city results store a POI category, so the travel search drops most trip origins
- `rumbo-11y.251`: Travel search counts a truncated or refused sub-call as one search
- `rumbo-3aq.194`: Add userinfo and port cases to the official OpenAI host check tests
- `rumbo-3aq.195`: Add citation port/userinfo, Gemini title case and hostile title cases to the travel search tests

---

## Task 5: Chat sheet: screen reader text, back-button history, dangling question, capped-wait e2e

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.250 rumbo-11y.243 rumbo-11y.231 rumbo-3aq.201`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Frontend chat (ChatSheet.tsx, AssistantLauncher.tsx) plus the assistant send_message dedupe.

- `rumbo-11y.250`: Chat status region announces the raw reply text, so screen readers hear markdown syntax
- `rumbo-11y.243`: Chat history entry: stale entry after navigating away and a reopen race swallow a back press
- `rumbo-11y.231`: Interrupted chat answer: the stored dangling question shows twice after a reload
- `rumbo-3aq.201`: Chat capped-wait recovery has no e2e

---

## Task 6: Reflow legs and checklist ever_shared backfill

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.237 rumbo-11y.247`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Backend data correctness (planner/apply.py, checklist ever_shared data). Needs Docker. A data migration is fine here; it only runs against test databases in the sandbox.

- `rumbo-11y.237`: Reflow apply drops the legs of a kept stop whose place changes
- `rumbo-11y.247`: Items private at migration 0054 but shared before keep ever_shared false and lose their removal tombstone

---

## Task 7: Backend test gaps and flakes

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-3aq.180 rumbo-3aq.176 rumbo-3aq.177 rumbo-3aq.191 rumbo-3aq.190`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Backend tests only (sync, polls, journal, assistant turn lock). Needs Docker.

- `rumbo-3aq.180`: Edge tests for booking-expense sync update and the assistant's night spread
- `rumbo-3aq.176`: Viewer tests that post a member without accepting the invite test a non-member, not a viewer
- `rumbo-3aq.177`: No concurrency test races a poll unvote against a close
- `rumbo-3aq.191`: Track upload rate limit has no test
- `rumbo-3aq.190`: test_turn_lock 5 s entered.wait timeouts flake on a slow database

---

## Task 8: Day sheet: trip-level sections, Add transport default, Save to wishlist, lodging default, row menu focus

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.219 rumbo-11y.194 rumbo-11y.186 rumbo-11y.223 rumbo-11y.241 rumbo-3aq.197`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Frontend trips/day (DaySheet.tsx, AddStop.tsx, LodgingPicker.tsx, AddTransportSheet.tsx) and shared/ui/RowMenu.tsx. rumbo-11y.223 was decided 2026-12-08: preselect only the open day's night.

- `rumbo-11y.219`: Trip-level warnings, polls and note are far below a long itinerary and hidden while a day is open
- `rumbo-11y.194`: Add transport sheet opened before the trip loads gets no origin default
- `rumbo-11y.186`: 'Save to wishlist' from day search swallows failures and shows a stale or misleading saved status
- `rumbo-11y.223`: LodgingPicker defaultNights: undecided default when every stay night is already lodged
- `rumbo-11y.241`: RowMenu drops focus to body after a pick or a trigger-click close
- `rumbo-3aq.197`: Row-menu negative checks query role button, but Save to wishlist / Add to vote are menuitems

---

## Task 9: Itinerary: arrival-only transfer date, origin leg badges, ?day= deep link

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.215 rumbo-11y.200 rumbo-11y.216`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Frontend trips/itinerary (TransferBar.tsx, ItineraryList.tsx) and the trip route's search params in app/router.tsx.

- `rumbo-11y.215`: Transfer bar shows no date for an arrival-only booking
- `rumbo-11y.200`: Origin legs get unpaved/ferry warnings but no badge in the day view
- `rumbo-11y.216`: Open a specific day from a link: ?day=<id> on the trip route for Today and notifications

---

## Task 10: Overlays: phone overflow menu above the tab bar, sheets below the sync conflict panel

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.249 rumbo-11y.230 rumbo-3aq.175`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Frontend CSS of the trip overflow menu and the shared sheet backdrop, plus the overflow menu visual check.

- `rumbo-11y.249`: Phone overflow menu's last rows sit under the tab bar fade; check Delete trip stays reachable
- `rumbo-11y.230`: Full-screen dialogs and sheets still cover the sticky sync conflict panel
- `rumbo-3aq.175`: Visual spec checks the phone overflow menu only at 390px

---

## Task 11: Login: keep the code screens across a reload, fix the auth e2e flakes

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-11y.242 rumbo-3aq.209 rumbo-3aq.172`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

frontend/src/features/auth/LoginPage.tsx and frontend/e2e/auth.spec.ts.

- `rumbo-11y.242`: Keep the login code screens across a reload (phone code screen and PC code field)
- `rumbo-3aq.209`: e2e auth.spec.ts:25 and :100 stay on 'Check your mail' after sign-in in the sandbox
- `rumbo-3aq.172`: e2e auth.spec.ts:117 deep-link sign-in flakes under heavy load

---

## Task 12: Frontend unit test flakes under parallel load

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-3aq.199 rumbo-3aq.196 rumbo-3aq.184 rumbo-3aq.183 rumbo-3aq.182 rumbo-3aq.181 rumbo-3aq.179 rumbo-3aq.186 rumbo-3aq.185`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

Vitest only. Most share one cause: default findBy/waitFor timeouts on Dexie or lazy-load waits. Fix the cause per test, don't just raise global timeouts.

- `rumbo-3aq.199`: Flaky: SyncConflictWarning '--sync-warning-offset' 'removes the property once the last conflict is resolved' fails under load
- `rumbo-3aq.196`: Fix flaky TripPage.itinerary test 'keeps every stay section observed once'
- `rumbo-3aq.184`: Flaky: SharedTripPage map-chunk failure test exceeds its timeout under load
- `rumbo-3aq.183`: Flaky: NotificationBell 'announces the unread count' times out under load
- `rumbo-3aq.182`: Flaky: ChecklistPage 'suggest items with AI' tests time out in waitFor under load
- `rumbo-3aq.181`: Budget settle-up tests time out on findBy under parallel load
- `rumbo-3aq.179`: BookingDetailPage 'use as lodging' test fails under parallel load
- `rumbo-3aq.186`: PrivateNote unmount-flush test has a 300 ms window against IndexedDB
- `rumbo-3aq.185`: Flaky: RouteLinks German labels test times out on a cold full run

---

## Task 13: Phone e2e flakes in the sandbox

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-3aq.210 rumbo-3aq.207 rumbo-3aq.206`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

frontend/e2e phone specs (phone-sheet-scroll, phone-map, phone-map-pages, phone-screens) and e2e/fixtures/phone.ts.

- `rumbo-3aq.210`: phone-sheet-scroll.spec.ts:46 full detent: day buttons missing from the Day plan sheet
- `rumbo-3aq.207`: phone-map and phone-map-pages drag/pinch e2e fail without network to tiles.openfreemap.org
- `rumbo-3aq.206`: phone-screens city-trip 'no screen overflows the phone width' times out on page.goto in the sandbox

---

## Task 14: E2E coverage gaps and shared fixtures

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-3aq.211 rumbo-3aq.208 rumbo-3aq.205 rumbo-3aq.204 rumbo-3aq.203 rumbo-3aq.200 rumbo-3aq.192 rumbo-3aq.202`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

frontend/e2e specs and fixtures. rumbo-3aq.202 moves repeated mocks into e2e/fixtures/ and touches many specs, so do it last in this task.

- `rumbo-3aq.211`: road-warnings e2e city-trip case asserts no warnings while feasibility is mocked empty
- `rumbo-3aq.208`: checklist e2e 'order survives a sync round trip' reloads from the local store, not the server
- `rumbo-3aq.205`: poi-search replace-lodging e2e does not check the new lodging is the parking place
- `rumbo-3aq.204`: Fake sync server does not close wishlist position gaps on delete
- `rumbo-3aq.203`: Small e2e gaps left after rumbo-zyu: transit 429 recovery, planner usable after 409, budget ideas empty/offline
- `rumbo-3aq.200`: Transit e2e: viewer, road trip and Today's Take transit link uncovered
- `rumbo-3aq.192`: E2E: click-through back at the top on AI settings and documents, and chat back on desktop
- `rumbo-3aq.202`: e2e specs re-declare blockTiles, trip, expense and German me mocks instead of sharing fixtures

---

## Task 15: Release script, nginx Referer and test tooling

Run `bd dolt pull` first (the beads only sync through Dolt), then implement these beads with `/next-task-beads rumbo-28d.7 rumbo-28d.5 rumbo-3aq.189 rumbo-3aq.188 rumbo-3aq.187`. Follow each bead's acceptance criteria; out-of-scope problems go in as findings via next-task-findings. Run `bd dolt push` at the end.

scripts/release.sh, frontend/nginx config, .claude/scripts/red-green-check.sh and the hard-coded strings scanner. rumbo-3aq.187/.188 may surface real hard-coded strings; fix those in the same task.

- `rumbo-28d.7`: release.sh: refuse url.*.insteadOf rewrites of origin, not only pushInsteadOf
- `rumbo-28d.5`: Share page URL can reach the nginx error log through the Referer of other /api calls
- `rumbo-3aq.189`: red-green-check.sh treats helpers under src/test/ as test files and reports GREEN-ON-OLD
- `rumbo-3aq.188`: Hard-coded strings scanner misses template literals, && literals and ternaries inside JSX callbacks
- `rumbo-3aq.187`: noHardcodedStrings tests don't scan shared/api, shared/i18n, shared/sun and shared/money.ts
