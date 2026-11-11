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
| `--color-ink-inverse-muted` | `#A9BEC7` | inactive tab labels on the dark bar |
| `--color-accent` | `#0B6E8F` | route line, primary buttons, selection |
| `--color-pop` | `#FF6B4A` | destination marker, single highlight |
| `--color-surface-glass` | `rgba(255,255,255,0.86)` + `blur(24px)` | sheets, cards over the map |
| `--color-surface-glass-soft` | `rgba(255,255,255,0.72)` + `blur(16px)` | small floating controls |
| `--color-surface-tint` | `#E6F1F4` | chips, stop time tiles |
| `--color-bar` | `rgba(15,37,48,0.92)` + `blur(20px)` | bottom tab bar |
| `--color-map-land` / `--color-map-water` / `--color-map-road` | `#E4EEE6` / `#BFDDE6` / `#FFFFFF` | MapLibre style base |
| `--color-map-label` / `--color-map-label-halo` | `#34505C` / `#EEF4F1` (dark `#C3D4DA` / `#0F1B20`) | MapLibre place and road name labels |
| `--color-warning-bg` / `--color-warning-ink` | `#FFF1E0` / `#6B3A0E` | feasibility warnings |
| `--color-danger-bg` / `--color-danger-ink` | `#FFE6DF` / `#A33A1E` | blocking issues, destructive actions |
| `--color-success-bg` / `--color-success-ink` | `#DCEFE6` / `#0F5A3E` | booked, settled |
| `--color-scrim` | `rgba(15,37,48,0.32)` | modal backdrop behind confirm dialogs |
| `--opacity-disabled` | `0.5` | disabled controls (both themes) |
| `--color-qr-surface` | `#FFFFFF` in both themes | backdrop behind QR codes and ticket images (scanners need a light background) |

### Color, dark ("Glass Coast at night")

Same structure, derived from the light palette: ink `#E8F1F4`, muted `#9DB3BC`, accent `#4FB3D4`, pop `#FF8466`, glass `rgba(16,30,38,0.82)`, tint `#16303B`, map land `#0F1B20`, water `#0B2A35`, roads `#1E3440`, scrim `rgba(0,0,0,0.45)` (a dark backdrop; the light scrim would wash out at night). Follows `prefers-color-scheme`, with a manual override in settings.

### Type

- Family: **Plus Jakarta Sans** (400, 500, 600, 700, 800), self-hosted for offline use.
- Scale: display 26/800/−0.03em (screen titles), title 20/700, body 15/500, label 13/600, caption 12/600.
- Numbers in stats use tabular figures.

### Shape, space, depth

- Radii: `--radius-sheet` 28px, `--radius-bar` 22px, `--radius-control` 14px, `--radius-chip` 10–12px, pills fully round.
- Spacing scale: 4, 6, 8, 10, 12, 14, 16, 18, 24, 32.
- Shadow: `--shadow-float` `0 20px 40px rgba(15,37,48,0.12)` for sheets; nothing else casts shadows.
- Motion: springs from the apple-design skill (snappy for chips and press, smooth for sheets); sheets snap to peek / half / full.

## Components

- **Glass sheet:** the main surface over the map; drag handle, snap points, scrolls inside at full height.
- **Day pills:** horizontal, scrollable strip at the top; selected day = ink pill with white text.
- **Stop row:** 40 px time tile (tint background, accent time; coral tile for the overnight stop) + name (15/700) + meta line (13, muted).
- **Stat chips:** drive time, distance, budget (`€42 of €60`) as tint chips.
- **Warning chip:** warning colors, one line, tappable for details and suggested fix.
- **Primary action:** 44 px accent square-round button; the AI assistant button uses the sparkle icon and only appears when the user has an AI key.
- **Tab bar:** floating dark glass bar, 64 px high, 12 px from the edges: Plan, Map, Budget, Bookings. Phone layout only (below 1024 px); on desktop there is no bar and Budget/Bookings stay header links. Plan = the day sheet expanded over the map, Map = the sheet collapsed to its peek (map full-screen); Budget and Bookings open their screens, which show the bar too. The phone header keeps a slim row: All trips, Today, Members, Share (decided 2026-11-11).
- **Icons:** one stroke icon set (Lucide), 2 px stroke, 20 px; never emoji.

## Desktop layout

Decided 2026-11-09 (breakpoint set to 1024 px on 2026-11-10). From **1024 px** viewport width (`DESKTOP_QUERY` in `frontend/src/shared/styles/layout.ts`, the only place the breakpoint is defined; components read it with `useDesktopLayout()` and expose it to CSS as `data-layout='desktop'`, because media queries cannot use tokens and feature CSS may not hardcode sizes) the trip page uses a **left side panel**; below it the phone layout applies unchanged.

- **Panel:** one fixed glass surface (`--size-panel`, 400 px wide) on the left, `--space-7` from the top, bottom and left edges, `--radius-sheet`, same glass, border and shadow as the phone sheet. The map stays full-bleed behind and to the right of it.
- **Content:** the trip header (back / members links, title, meta, offline map control) on top, the day sheet filling the rest. The sheet scrolls inside the panel; the header stays put. The header and sheet lose their own glass, border and shadow: the panel is the surface.
- **Sheets in the panel slot:** the assistant chat and the AI draft (planner) sheets replace the day sheet in the same slot below the header, as on the phone.
- **No drag or snap points:** the sheet always fills the panel, so the resize handle is not rendered (`data-snap` is `full`). The sheet stays a labelled region and all controls keep their keyboard behaviour.
- **Floating buttons:** the assistant (sparkle) and draft buttons stay in the top-right corner of the viewport, over the map, and never overlap the panel.
- **Other pages** (lists, settings, forms) keep their centered single column; the panel pattern applies to trip screens only.

## Screens in scope (MVP)

Start page (tagline "Find your course."), sign-in, trip list, trip day view (as in the mockup), stop detail, map-only view, budget and splits, bookings list and detail, AI settings, assistant chat sheet, email-import review.

## Map style

MapLibre with a custom style built at runtime from the `--color-map-*` tokens (light/dark), on keyless OpenFreeMap vector tiles, so no tile API key reaches the client.

## Not decided yet

- App icon and logo mark.
- Final dark palette check against real map tiles.
