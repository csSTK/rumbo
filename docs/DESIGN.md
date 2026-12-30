# Rumbo design: Glass Coast

_Status: approved direction, 2026-11-08. Reference mockup: https://claude.ai/artifact/E96P4yypmmph4vkVRp4Tai (board "C · Glass Coast")._

Modern, light and calm. **The map is the app**: it fills the screen, and content floats above it on frosted glass. Color only where it carries meaning (route, destination, warnings). All UI also follows the `apple-design` skill (press feedback, springs, reduced motion).

## Principles

1. **Map first.** Trip screens show the map full-bleed; days, stops and details live in a glass sheet over it. Lists without a map (budget, settings) use the same surfaces on a plain background.
2. **One accent, one pop.** Ocean blue for the route, actions and selection; coral only for the destination / the one thing that matters on screen.
3. **Glass, not boxes.** Floating surfaces are translucent white with blur, a hairline white border and a soft, wide shadow. No hard borders between sections; use spacing.
4. **Big, tight headlines; quiet body.** Heavy, slightly negative-tracked titles; regular body text with muted secondary lines.
5. **Thumb-friendly.** Mobile first (390 px wide reference), touch targets ≥ 44 px, primary actions in the bottom half. On desktop the same content moves into a left side panel (see Desktop layout).

## Tokens (start values)

Defined in `frontend/src/shared/styles/tokens.css`; feature CSS uses `var(--token)` only.

### Color, light

| Token | Value | Use |
| --- | --- | --- |
| `--color-ink` | `#0F2530` | text, dark pills, tab bar |
| `--color-ink-muted` | `#4A6470` | secondary text (≥ 4.5:1 on glass) |
| `--color-ink-inverse-muted` | `#A9BEC7` (dark `#9DB3BC`) | inactive tab labels on the dark bar |
| `--color-ink-inverse` | `#FFFFFF` (dark `#E8F1F4`) | active tab label on the dark bar, text on ink surfaces (selected rail item) |
| `--color-accent` | `#0B6E8F` | route line, primary buttons, selection |
| `--color-pop` | `#FF6B4A` | destination marker, single highlight |
| `--color-surface-glass` | `rgba(255,255,255,0.86)` + `blur(24px)` | sheets, cards over the map |
| `--color-surface-glass-soft` | `rgba(255,255,255,0.72)` + `blur(16px)` | small floating controls |
| `--color-surface-tint` | `#E6F1F4` | chips, stop time tiles |
| `--color-bar` | `rgba(15,37,48,0.92)` + `blur(20px)` | bottom tab bar |
| `--color-map-land` / `--color-map-water` / `--color-map-road` | `#E4EEE6` / `#BFDDE6` / `#FFFFFF` | MapLibre style base |
| `--color-map-label` / `--color-map-label-halo` | `#34505C` / `#EEF4F1` (dark `#C3D4DA` / `#0F1B20`) | MapLibre place and road name labels |
| `--color-preview-land` | `#E4EEE6` light / `#1D3A47` dark | route-preview inset on cards, distinct from the card surface |
| `--color-warning-bg` / `--color-warning-ink` | `#FFF1E0` / `#6B3A0E` | feasibility warnings |
| `--color-danger-bg` / `--color-danger-ink` | `#FFE6DF` / `#A33A1E` | blocking issues, destructive actions |
| `--color-success-bg` / `--color-success-ink` | `#DCEFE6` / `#0F5A3E` | booked, settled |
| `--color-scrim` | `rgba(15,37,48,0.32)` | modal backdrop behind confirm dialogs |
| `--opacity-disabled` | `0.5` | disabled controls (both themes) |
| `--color-qr-surface` | `#FFFFFF` in both themes | backdrop behind QR codes and ticket images (scanners need a light background) |

### Color, dark ("Glass Coast at night")

Same structure, derived from the light palette: ink `#E8F1F4`, muted `#9DB3BC`, accent `#4FB3D4`, pop `#FF8466`, glass `rgba(16,30,38,0.82)`, tint `#16303B`, map land `#0F1B20`, water `#0B2A35`, roads `#1E3440`, scrim `rgba(0,0,0,0.45)` (a dark backdrop; the light scrim would wash out at night). Follows `prefers-color-scheme`, with a manual override in settings.

### Size (phone tab bar)

| Token | Value | Use |
| --- | --- | --- |
| `--size-bar` | `4rem` (64 px) | tab bar height |
| `--size-bar-clearance` | `--size-bar` + 2 × `--space-5` (12 px) + `env(safe-area-inset-bottom)` | space content above the tab bar must leave free: the bar, both 12 px gaps and the home-indicator inset (bottom offset of floating sheets and the update prompt) |

### Type

- Family: **Plus Jakarta Sans** (400, 500, 600, 700, 800), self-hosted for offline use.
- Scale: display 26/800/−0.03em (screen titles), title 20/700, body 15/500, label 13/600, caption 12/600.
- Numbers in stats use tabular figures.

### Shape, space, depth

- Radii: `--radius-sheet` 28px, `--radius-bar` 22px, `--radius-control` 14px, `--radius-chip` 10–12px, pills fully round.
- Spacing scale: 4, 6, 8, 10, 12, 14, 16, 18, 24, 32.
- Page widths: `--content-wide` (64rem) for wide standalone pages; `--size-summary` (17rem) for the summary column of the booking import review.
- Shadow: `--shadow-float` `0 20px 40px rgba(15,37,48,0.12)` for sheets; nothing else casts shadows.
- Motion: springs from the apple-design skill (snappy for chips and press, smooth for sheets); sheets snap to peek / half / full.

## Components

- **Glass sheet:** the main surface over the map; drag handle, snap points, scrolls inside at full height.
- **Itinerary (replaces the day pills, 2026-12-05):** the trip is one scrolling list in the glass sheet, with no pill strip and no Trip/day split. From top to bottom:
  - **Readiness line:** a progress ring with "N% planned" and the open counts (nights without a place to sleep, transfers without transport); editors get buttons that open the lodging picker or Add transport, viewers read text. Without stays it reads "Set up your route".
  - **Stay section:** a header (number, place, nights, date range, nights stepper, move and delete for editors), the stay's lodgings with Add hotel / Add place to sleep, then its day rows. The section is a labelled group ("Stay Lisbon"). **Cities / Day by day (2026-12-26):** a pill switch under the readiness line (`SegmentedToggle`, shared with Everyone / Mine; shown when the trip has stays) chooses the view, stored per trip in localStorage (`itinerary/planView.ts`). In Cities (the default) each stay is a card whose header is one 44 px button (`aria-expanded`, `aria-controls`; chevron turns when open) showing number, place, nights, date range, lodging names and, so folding hides no problem, a warning-coloured line with icon and text for nights without a place to sleep and for the count of day warnings; stepper, move, delete, lodging actions and Add hotel appear only unfolded. One city is open at a time; opening a day from anywhere unfolds its city, folding a city closes its open day, a trip's only city starts unfolded. Day by day is the plain list. Travel days, other days, transfer bars, Start/Back, Add day and Add a stay show in both views. The chevron and press motion drop under reduced motion. The Trip overview disclosure above the list starts folded in the Cities view when the trip has stays (its trigger keeps the warning and open-vote counts), so the first city is on screen without scrolling; it stays open in Day by day and on trips without stays, and the user's own open or fold wins until a day is opened or closed.
  - **Fewer nights (2026-12-28):** lowering a stay's nights asks what happens to its last day: delete it, keep it without a stay (it moves to the days outside stays and loses its lodging), or cancel. No undo.
  - **City hint (2026-12-28):** a trip with planned days but no stays shows editors a card "See your plan by city" instead of the readiness line; its button opens Quick setup. Cities are never derived from the stops.
  - **City pins (2026-12-26):** on the Plan map a stay pin is a button (tap, Enter or Space; 44 px target) named like "Porto, 3 nights": it unfolds that city, scrolls its card to the top of the plan, closes an open stop detail and, from the phone's peek, lifts the sheet to half (in Day by day it only scrolls, the view is unchanged). While a city is unfolded and no day is open the map frames that city's stops, lodgings and stay place (any travel style); folding it frames the trip again, an open day keeps its own framing, and a draft or import preview is framed instead of the city while it shows. The unfolded city's pin is the highlighted one (accent fill and halo). Focus is an ink outline, distinct from that halo and instant; after Enter or Space the rebuilt pin keeps focus (found again by id, no map scroll) unless something else took it. Press feedback is a ring that converges on the dot (`--press-scale`, `--duration-press`, `--ease-out`; never a transform on the pin, MapLibre positions it with one); map movement, the ring and the scroll are instant under reduced motion. While the chat, planner or import sheet covers the plan, and on the desktop overview map of the other sections, the pins are display-only. A stop that sits at its stay's place never covers the pin's tap (it passes through). When the Trip overview bar is folded the readiness line below it keeps the section gap (`--space-5`).
  - **Day row:** a button with `aria-expanded`: date tile (weekday and date), title (else "Day N", ellipsis), one meta line (the first issue, errors first, else "N stops · arrives HH:MM") and an Ideas chip on an empty day. Named by its title or "Day N" ("Day N, no stay" outside stays). Exactly one row is open; tapping the open row closes it. Only the open row renders content.
  - **Transfer bar:** between two stays and to or from the trip origin, a travel day with mode, number, date and times in the places' zones (+1 for a next-day arrival), or a warning bar "No transport booked from A to B" with Add transport for editors. Labelled "Transfer from A to B".
  - **Day timeline:** the open day as a list ("Timeline of Day N") under its row: wake up at last night's lodging, the leg into the first stop (Take transit on city trips), stop rows with time tiles and legs between them, an empty slot with Add stop, Ideas and Explore nearby, tonight's place to sleep, the sun line.
  - **More for this day:** one disclosure button under the timeline (`aria-expanded`) that holds every other day tool: participants, day transport, Optimise order, move earlier/later and delete day, Fix this day, budget ideas, votes, private note, journal, photos and GPX import/export. The panel stays mounted while closed.
  - The selected state uses the ink style (ink background, `--color-ink-inverse` text); the stay in view gets an accent fill and halo on the map.
- **Stop row:** 40 px time tile (tint background, accent time; coral tile for the overnight stop) + name (15/700) + meta line (13, muted).
- **Stat chips:** drive time, distance, budget (`€42 of €60`) as tint chips.
- **Warning chip:** warning colors, one line, tappable for details and suggested fix.
- **Primary action:** 44 px accent square-round button; the AI assistant button uses the sparkle icon and only appears when the user has an AI key.
- **Tab bar:** floating dark glass bar, 64 px high, 12 px from the edges: Plan, Map, Budget, Bookings. Phone layout only (below 1024 px); on desktop there is no bar, the icon rail replaces it (see Desktop layout). Plan = the day sheet expanded over the map, Map = the sheet collapsed to its peek (map full-screen); Budget and Bookings open their screens, which show the bar too. The phone header is one compact bar: a back chevron to All trips, the trip title and the same overflow menu (decided 2026-12-05, replacing the text link row of 2026-11-11 and the collapse chevron of rumbo-jt7), so the map stays visible above the sheet peek.
- **Icons:** one stroke icon set (Lucide, individual imports, decorative `aria-hidden`), 2 px stroke, 20 px; inline icons next to text (stat and warning chips, weather) are 14 px; never emoji.

## Desktop layout

Decided 2026-11-09 (breakpoint set to 1024 px on 2026-11-10). From **1024 px** viewport width (`DESKTOP_QUERY` in `frontend/src/shared/styles/layout.ts`, the only place the breakpoint is defined; components read it with `useDesktopLayout()` and expose it to CSS as `data-layout='desktop'`, because media queries cannot use tokens and feature CSS may not hardcode sizes) the trip page uses a **left side panel**; below it the phone layout applies unchanged.

- **Panel:** one fixed glass surface (`--size-panel`, 400 px wide) on the left, `--space-7` from the top, bottom and left edges, `--radius-sheet`, same glass, border and shadow as the phone sheet. The map stays full-bleed behind and to the right of it.
- **Content:** Plan's panel shows the trip header (title and meta, plus one overflow button) on top, with the day sheet filling the rest. The day sheet scrolls inside the panel; the header stays put. The other sections (Today, Bookings, Budget, Packing, Wishlist, Essentials, Members) fill the panel slot under one shared slim panel header (`TripPanelHeader`, mounted once by `TripShell`: trip title, notification bell, overflow menu; see Trip header overflow). The header and sections lose their own glass, border and shadow: the panel is the surface.
- **Trip header overflow:** decided 2026-11-21. The header belongs to Plan's panel and holds no text link row. A single "more" (⋯) icon button opens a menu with Members, Share, Essentials, Export (GPX and .ics), Sync to calendar, Duplicate trip, Save as template and the offline map control. Updated 2026-12-21 (rumbo-zmi.191, rumbo-zmi.134): every desktop section shows the same title, bell and menu, so Share and Export work without going to Plan first; the menu, its sheets (Share, Duplicate, template, notifications) and the offline map control live in one component (`TripHeaderMenu`) that Plan's header and the shared panel header both mount, never a copy per page. Plan keeps its own richer header (title, expand toggle, meta, Edit/Delete) with the same bell and menu, plus Quick setup and Import a plan, which need Plan's state. Closing any of these sheets returns focus to the menu button. Viewers get the same header with only the entries they may use (no Share). "All trips" is in the icon rail, so the header has no back link on desktop. On phones (decided 2026-12-05) the menu lists Today, Edit trip, Share, Members, Packing list, Wishlist, Trip story, Export, the offline map control and, last and destructive, Delete trip (owner, with a confirm); Edit is for editors and owners. The header shows no meta line or Edit/Delete row and has no collapse toggle. **Notifications on phones (decided 2026-12-21, rumbo-zmi.134):** the phone Plan header stays one slim bar at 390 and 320 px with a long title, so it has no bell; a dot on the more button and "More, N unread" in its label show unread notifications, and "Notifications" is the first menu entry (same sheet, same query). The other phone trip screens (Today, Bookings incl. new/detail, Budget, Packing, Wishlist, Essentials, Members, Story) have only a back link in their top row, so the bell sits at the end of that row (`TripBackBar`).
- **Icon rail:** decided 2026-11-21. A slim vertical glass strip, `--size-rail` wide, on the left of the panel, with the same top and left inset (`--space-7`), radius and glass as the panel, so it reads as one surface with it. Items from top to bottom: **All trips** (back to the start screen, set apart by a divider), then **Plan**, **Today**, **Bookings**, **Budget**, **Packing**, **Story**. Each item is a Lucide icon (20 px) with a short label below it, in a target at least 44 px high. The current section has `aria-current="page"` and uses the selected style (ink background, white text). Members is not in the rail; it lives in the header overflow menu. Every item is one click away, and the rail is shown on all trip screens.
- **Sections in the panel slot:** Plan (the day sheet), Today, Bookings (including new and detail), Budget, Packing and Members open in the same slot, as the assistant chat and the AI draft (planner) sheets do on the phone. Switching sections changes only the panel content. The map stays mounted and is not re-created. When the section is not Plan, the map shows the whole-trip overview (all stops and routes framed); sub-pages add no new map interactions.
- **Story exception:** decided 2026-11-21. Story (A4 photobook sheets for print) cannot fit the panel, so it keeps its full-width page with no map and no panel. It shows the shared header as a slim row above the page (bell and menu; the cover carries the title; hidden in print); the rail stays visible on its left.
- **Expanded panel:** an Expand toggle (chevrons, in the panel's title bar) widens Plan's panel from the list (`--size-panel`) to two columns, `--size-panel-expanded` (800 px, never leaving the map less than `--size-map-min`): the itinerary list on the left, the opened day on the right (the trip overview tools while no day is open), each column scrolling on its own. Collapse returns to the list; the choice is stored per device. The width change animates with `--duration-base` and not at all under `prefers-reduced-motion`. The map highlights the stay whose section is in view with an accent fill and halo.
- **Sizes:** all desktop sizes come from named tokens, never literal values in feature CSS. The rail width is `--size-rail`; the panel width is `--size-panel` (`--size-panel-expanded` when expanded).
- **No drag or snap points:** the sheet always fills the panel, so the resize handle is not rendered (`data-snap` is `full`). The sheet stays a labelled region and all controls keep their keyboard behaviour.
- **Floating buttons:** the assistant (sparkle) and draft buttons stay in the top-right corner of the viewport, over the map, and never overlap the panel.
- **Other pages** (settings, forms, budget lists) keep their centered single column. The panel pattern applies to trip screens and to the new-trip sheet ("Where to?", see New trip); the start screen uses a centered max-width column (see Start screen).

## Booking import review

Decided 2026-12-28. Mock: https://claude.ai/artifact/2fSYTkiNat2nC7fb9pLHHd (phone screens and "Desktop A"; Desktop B is rejected). `/inbox` shows one card per email or file.

- **Phone (below 1024 px):** one column: title, trip picker with the date-fit line, the journeys, booking code and total price, then Ignore and Add side by side. A card with a single booking starts with that booking, then trip and price.
- **Desktop (from 1024 px):** a standalone page `--content-wide` wide, not the trip panel layout. The card has two columns: journeys and other bookings left, each leg on one line (departure, duration, arrival, number); the summary right (`--size-summary`): trip, fit line, code and total per ticket, errors, Add above Ignore. A leg is edited in place in the left column. Failed, pending and done cards are one column.
- **Order:** DOM and keyboard order follow what is seen in both layouts; crossing the breakpoint moves blocks without remounting them.
- **Tickets:** the legs of one email or file with the same confirmation code (trimmed, any case) are one ticket; legs without a code join it when the file has exactly one code; otherwise they form one group for display only and never share a price (each keeps its own). Legs are ordered by departure and consecutive legs less than 24 h apart are one journey; such a chain that ends where it started is split at its longest gap (same-day return). Two journeys where the second goes back the way of the first read as Outbound and Return. With several tickets, or other bookings beside a ticket, each code and price block names its route.
- **Price:** one price, or the same price repeated on several legs, is the ticket total. It is saved once, in full, on the earliest leg being added, never split; later adds send none. Different prices stay on their legs, never summed.
- **Unticked** legs stay in the inbox until added or the item is ignored; after a partial add the card says how many are left.
- **While a leg is open** the journeys and their order stay as they were, and regroup when it is closed, with focus on that leg's Edit. A failed add moves focus to the error by the button.
- **Same file again:** a file still waiting is not imported a second time; its card is focused and says so under the heading. A file whose bookings were already added says so on the Bookings page, with Import again.
- **Times without a zone** show the clock as printed in the booking, with a warning, and are read in the zone of the picked place. While a zone is unknown the leg and its journey show no duration.

## Start screen

Decided 2026-11-11. Mock: direction B, phone "B · Start" and desktop "B · Start · Desktop" in https://claude.ai/artifact/JVck9HV56htrteu5c8xmo9. The start screen is the home page: it leads with the next trip, so the user sees what is coming before anything else.

- **Greeting:** a small line with the user's `display_name`; the name is omitted when it is empty.
- **Headline:** big display type "Find your course.", followed by the subline "Plan road trips, backpacking and city trips together, offline-ready."
- **Next-up card:** the nearest trip whose `end_date` is today or later. It shows a route preview (the `RoutePreview` SVG line through the trip's stop coordinates from the local store, no map tiles), title, dates, style, stop count and a countdown: "N days to go" in tabular figures, or "Today" / "On the road" while the trip is ongoing.
- **Later:** a list of the other upcoming trips. Trips without dates go into Later.
- **Past trips:** a single "Past trips" toggle (with count, only when there are past trips) that reveals the past trips in place.
- **Primary action:** "Plan a new trip", a 44 px accent button (`--size-touch`) in the bottom half of the phone screen. It opens the New trip sheet. On phones it comes last in the tab and reading order (after Next up, Later and the Past toggle), matching its place at the bottom; on desktop it stays in the headline column.
- **Empty state:** with no trips the Next-up card is replaced by a clear call to action to plan the first trip.
- **Offline:** all content comes from the local store, so the screen works without a connection.
- **Desktop (≥ 1024 px):** a centered max-width column (`--content-wide`, 64rem). The headline sits left and the Next-up card right; Later is laid out as a grid.

## New trip

Decided 2026-11-11. Mock: direction A, phone "A · New trip" and desktop "A · New trip · Desktop" in https://claude.ai/artifact/JVck9HV56htrteu5c8xmo9. "New trip" and "Plan a new trip" open the **"Where to?"** sheet over a full-bleed map: the destination comes first, the rest is optional. The sheet is the `?new` search param of the start screen: opening it adds one history entry, so browser and Android back close it; Cancel, Escape, the backdrop and a swipe remove that entry again, a created trip replaces it, and a reload or shared link with `?new` opens the sheet.

- **Surface:** phone, a glass bottom sheet over the map. Desktop, the form sits in the 400 px left panel over the map, using the same panel pattern as the trip page.
- **Where to?:** place search, reusing the existing place search used by stop add. It shows clear "not configured" and offline messages; offline there is no place search. Results are listed, and the map fits to and pins the picked place.
- **Travel style:** options from `STYLE_LABEL`, so the City trip style appears automatically.
- **Dates:** optional From and To.
- **Note:** "Name, budget and members can be set later."
- **Create trip:** the primary button.
- **Result:** the title is the picked place's name ("New trip" if no place is picked, editable later). The trip, Day 1 and, when a place is picked, the place as the first stop are written through the local-first write path (outbox), so creating works offline and syncs later. The app then opens the trip page. Without a place no stop is created.
- **Edit is unchanged:** editing a trip keeps the full form (`CreateTripSheet` in edit mode). Budget, vehicle and members are set after creation, not in this sheet.
- **Focus and dismissal:** focus is handled with `useDialogFocus`; Escape closes the sheet.

## Copy tone (German)

German UI copy uses the informal du-form ("Deine Reisen", "Speichere deine Route"), never Sie. Keep it short and direct like the English: verbs on buttons ("Speichern", "Reise planen"), no filler, no exclamation marks. Use `Reise`/`Reisen` for trips, `Etappe` or `Stopp` for stops, and keep brand and technical terms (Rumbo, Roadtrip, Backpacking) as is. Dates, numbers and currency come from `useFormatters()`, never hand-written.

## Manifest and HTML language

The web app manifest (`frontend/pwa-manifest.ts`) is one static file for every language, so its `description` stays English (the install prompt and store-style listings show it before any user setting is known). The app's own copy is translated through i18n. `frontend/index.html` keeps `lang="en"` as a static fallback; `shared/i18n/index.ts` sets `<html lang>` at startup and on every language change, and the boot in `main.tsx` applies the cached language before the app mounts (waiting at most 500 ms for it).

Dates, numbers and relative times in the UI come from the shared formatters (`useFormatters()` or `currentFormatters()`), never from a direct `Intl` call with a display language.

## Screens in scope (MVP)

Start page (see Start screen; tagline "Find your course."), new-trip sheet (see New trip), sign-in, trip list, trip day view (as in the mockup), stop detail, map-only view, budget and splits, bookings list and detail, AI settings, assistant chat sheet, email-import review.

## Map style

MapLibre with a custom style built at runtime from the `--color-map-*` tokens (light/dark), on keyless OpenFreeMap vector tiles, so no tile API key reaches the client.

**Transport on the map:** flight bookings with start and end places are drawn as great-circle arcs (computed on the device, split at the antimeridian), train, bus and ferry as straight dashed lines, each with the number as a small bold label at the midpoint. They use `--color-ink` (no new token) at 75% opacity and 2 px, so they read apart from the accent route lines and sit above them. A selected day shows only its transport, the overview shows all, and the overview fit includes the transport endpoints.

**Wishlist pins:** on the trip map a tapped wishlist pin (role button, Enter/Space) opens the pin card: focus moves into the card, Escape or Close closes only the card and returns focus to the pin (found again by its id when the map rebuilt its markers, focus without scrolling the map); after Remove or a successful Add to day the pin is gone, so focus goes to the trip title (synchronously, via a callback from the trip page); it is not a modal, so there is no focus trap. On the desktop overview map (non-index trip routes, `useOverviewMap`) the pins are display-only: role img, no tabindex, no card, because the card belongs to the Plan screen's sheets; open Plan to act on a wishlist place.

## Not decided yet

- App icon and logo mark.
- Final dark palette check against real map tiles.
