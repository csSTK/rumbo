# Public transport routing for city trips: research

Bead: rumbo-31c.1. Research only, no code. Facts checked on 2026-11-20. Where a source did not confirm a number, this document says so instead of guessing.

## What we need

City trips plan in the city with walking legs (ORS foot-walking). The deferred item in `HANDOFF.md` is public transport: "how do I get from stop A to stop B by bus, tram or metro, how long does it take, and when does it leave".

Rumbo is personal, self-hosted and open for others to run via `.env`, with no monetization (`HANDOFF.md`, "Not a business"). Users bring their own keys. Docker Compose is for local dev only, so any service we need must be optional and off by default, like Photon and the ORS key.

### How this fits `integrations/routing`

`Router.route(origin, destination, profile)` returns one `RoutedLeg` (distance, duration, one geometry line, countries) or `Unroutable`. `Profile` is `car | camper | ev | motorbike | foot`.

Transit does not fit that shape:

- The answer depends on time. A transit route needs a departure or arrival time, and `route()` has none.
- The answer is a list of parts: walk, tram line 5, walk, with stop names, departure times, transfers and a fare. A single `RoutedLeg` cannot hold that.
- Stops on a day have no times today, so we would have to pick a default (for example "next departure after the previous stop, within the day's date").

So `"transit"` should not be added to `Profile`. The clean fit is a second protocol in `integrations/routing/` (for example `TransitRouter.plan(origin, destination, when) -> TransitPlan | Unroutable`) with its own adapter, config and errors (reuse `RoutingError`, `RoutingQuotaError`, `RoutingNotConfiguredError`). The feasibility checks and the day view's leg list would then use it only for city-trip legs and show a summary leg (duration, line names, transfers) with the line geometry from the provider. This is a design hint for the follow-up bead, not a decision.

## Options compared

| | Transitous / MOTIS public API | Self-hosted MOTIS | Self-hosted OpenTripPlanner (GTFS) | Navitia | Google Routes API (transit) | HERE Public Transit v8 | Fallback: walking + deep links |
|---|---|---|---|---|---|---|---|
| **Coverage DACH + big EU cities** | Community aggregate of 1,800+ GTFS feeds from 55 countries (June 2025 figure), with realtime where published. Germany, Switzerland and Austria feeds exist in the project's tooling. Gaps are possible: a timetable missing from Transitous is simply missing | Whatever feeds we load. Germany nationwide (DELFI) and Switzerland/Austria feeds are available as open data | Same as MOTIS (GTFS, also NeTEx) | Strongest in France. Elsewhere depends on which feeds Navitia ingested per region; the docs show only French/US coverages as examples. Not verified for DACH | Best consumer coverage worldwide, including delays | Cities list exists in the docs but could not be read; unverified for DACH | Works everywhere the user's local app works |
| **Keys and cost** | No key. Free | No key. Free software (MIT); we pay for the server | No key. Free software (LGPL); we pay for the server | Key required. Free sandbox (fake Paris data only); production keys have limits and aggregator sites disagree on plans ($49-199 per month vs "custom enterprise"). Not verified | Key and billing account required. Pay per request; transit appears to bill as the basic Compute Routes tier, but price per 1,000 and free cap were not confirmed from Google's pages | Key required. Free Limited plan (1,000 requests per day) per HERE's pricing page; Base plan pay-per-transaction. Transit row not confirmed | None |
| **Terms for a self-hosted open app** | OK only for open-source, non-commercial, light use. Commercial use is not allowed. More than 720 `/plan` requests per 24 h from one project is flagged as heavy and needs coordination. Needs a `User-Agent` with app name, version and contact, and a visible link to transitous.org/sources. Best effort, no SLA. Every Rumbo instance would hit one shared API under one policy | Free. Feed licences apply (DELFI is CC BY 4.0 per Transitland, attribution to DELFI e.V.; some regional feeds differ, mostly CC BY or CC0). Not checked against official DELFI pages | Same as MOTIS | Terms not found in readable form. Open-data attribution likely | Google Maps Platform terms. Results may not be cached or stored beyond lat/lng (up to 30 days), no scraping or bulk download, and attribution as "Google Maps" is required, with extra rules when not shown on a Google map. This conflicts with offline use and with our own map | HERE terms not reviewed in detail. A commercial API with per-user keys | No terms problem. Deep links only open another app |
| **Offline usefulness** | Online only. We could store the chosen plan locally (our own copy of what the user saw), which the terms do not forbid but we did not check wording on storage | Online only. Same local copy of the chosen plan | Online only. Same | Online only | Online only, and caching limits make a stored plan legally doubtful | Online only | Walking legs stay offline. Deep link needs the other app and a connection |
| **Fit with `integrations/routing`** | New `TransitRouter` protocol and adapter, one HTTP client, OpenAPI spec exists (MOTIS 2 API is versioned). SSRF-safe client rules apply as for other adapters | Same adapter as Transitous, only a different base URL. One adapter covers both | Different API (GraphQL/REST), needs its own adapter | Own adapter, different data model | Own adapter, BYO key like AI keys, needs encrypted per-user storage | Own adapter, BYO key | No adapter. A pure link builder in the frontend (`mapsUrl` already exists) |
| **Effort** | Low: one adapter, config for base URL and contact string | Medium to high: an extra service (MOTIS image plus OSM extract plus feed downloads, daily feed refresh, realtime polling). Memory figures were not found; the project claims low memory and planet-scale on modest hardware, and a Transitous issue suggests the import step is memory-heavy. Must be measured with real DACH feeds. Optional service like Photon | High: Java, graph build (country-scale GTFS needs a lot of heap; one report for GraphHopper with Germany GTFS needed about 32 GB), build then serve steps, feed refresh | Medium: adapter, key handling, unclear terms | Medium: adapter, BYO key storage, billing setup for each user, caching and attribution rules | Medium: adapter and BYO key | Very low |

## Sources

- Transitous API usage policy: https://transitous.org/api/
- Transitous documentation (feeds, import, realtime polling): https://transitous.org/doc/
- Transitous coverage numbers (June 2025): https://planet.kde.org/volker-krause-2025-06-14-adding-public-transport-data-to-transitous
- MOTIS (MIT, GTFS, GTFS-RT, NeTEx, SIRI, REST with OpenAPI, "low memory" claim): https://github.com/motis-project/motis
- Transitous import memory discussion: https://www.github.com/public-transport/transitous/issues/11
- OpenTripPlanner container image docs: https://docs.opentripplanner.org/en/latest/Container-Image
- OpenTripPlanner 2 and NeTEx: https://docs.opentripplanner.org/en/latest/Version-Comparison
- Country-scale GTFS memory (GraphHopper, indicative only): https://discuss.graphhopper.com/t/serving-gtfs-of-germany-on-32-gb-ram/9981
- DELFI Germany feed licence (via Transitland, not the official page): https://www.transit.land/feeds/f-delfi~de
- Navitia docs: https://doc.navitia.io
- Navitia plans (aggregator, not authoritative): https://publicapis.io/alternatives/navitia-api
- Google Routes usage and billing: https://developers.google.com/maps/documentation/routes/usage-and-billing
- Google Routes policies (caching, attribution): https://developers.google.com/maps/documentation/routes/policies
- Google Routes SKU details: https://developers.google.com/maps/billing-and-pricing/sku-details/routes
- HERE Public Transit API v8: https://docs.here.com/transit/docs/readme-public-transit-api-v8
- HERE coverage: https://docs.here.com/transit/docs/coverage-transit
- HERE pricing plans: https://developer.here.com/pricing

## What could not be verified

- Navitia: DACH coverage, free-tier limits and licence text of the hosted service.
- HERE: the city list and the per-request price for transit.
- Google: the exact price per 1,000 for transit requests and the free monthly cap.
- MOTIS and OTP: real memory and disk numbers for Germany, Switzerland and Austria together. Only a test import with the real feeds will answer this.
- Official DELFI licence text and the registration requirement for the download.

A follow-up bead should treat these as spikes before committing to a provider.

## Recommendation

Two steps, in this order.

1. **First version: deep links plus Transitous, both optional.**
   - Add the fallback to every city-trip leg between two places: a "Take transit" button that opens Google Maps (or Apple Maps) transit directions for the two points and the day's date. It needs no key, no backend, no terms review, and works for every city. Walking legs stay as they are.
   - Add a `TransitRouter` adapter to the Transitous/MOTIS 2 API, using the user-agent and attribution rules above. Make the base URL a setting (`TRANSIT_URL`, default the Transitous production API) so it can later point to a self-hosted MOTIS with no code change. Show the plan in the day view as a summary leg and store the chosen plan in the local store so it still reads offline. Keep requests low: plan only on demand (user taps a leg), cache results per leg and time bucket, never scrape.
2. **Later, only if the 720-requests-per-day guidance or reliability becomes a problem: self-hosted MOTIS** as an optional extra container, the same way Photon is optional. It uses the same adapter. Do not build it now: it is a real extra service with feed refresh and unmeasured memory needs.

Why not the others:

- **OpenTripPlanner:** same data as MOTIS but heavier to run and a different API. MOTIS is MIT, lighter by its own account and already powers the public instance, so one adapter serves both.
- **Navitia:** unclear DACH coverage and unclear terms. Not worth the research until the others fail.
- **Google Routes and HERE:** both need a key and billing per user, add per-user key storage, and Google's caching and attribution rules conflict with offline use and our own map. They remain possible later as a bring-your-own-key option behind the same `TransitRouter` protocol, but they are not worth building first.

Risk to accept: Transitous is community-run and best effort, and its policy limits it to non-commercial open-source use. That matches Rumbo today (personal, open, no monetization) but would block any future paid or commercial hosting. If that ever changes, the same adapter works against a self-hosted MOTIS.

## Open questions for the user

1. Is a first version of "deep links only" (no in-app transit times) good enough, or do you want in-app times, lines and transfers from day one?
2. Are you fine depending on the Transitous public API (community-run, best effort, non-commercial open-source use only, a visible attribution link, contact string in the user-agent)? Which contact string should Rumbo send: a project URL, an email, or a configurable value per instance?
3. Should self-hosters be able to set their own MOTIS URL (`TRANSIT_URL`)? Should we plan the optional MOTIS container now or only after Transitous proves too limited?
4. Which regions matter most? Transitous coverage varies by city; if you travel mostly to specific cities (for example Berlin, Vienna, Zurich, Paris, Barcelona), should the next bead spike those first and tell you where timetables are missing?
5. Which time should a leg use when stops have no times: the next departure after now (live use in Today), the first departure after the previous stop's time, or a user-picked time per leg? Planning a future date needs a time of day.
6. Should the plan be stored with the trip (shared with all members, synced, shown offline, exported to .ics/GPX) or only shown on demand? Storing it makes planned times visible offline but they go stale.
7. Should transit time count in the feasibility checks (day overfull, no-overnight and so on) for city trips, or stay a hint only in the first version?
8. Do you want a bring-your-own-key option for Google or HERE later? If yes, accept that results then cannot be stored offline (Google) and that attribution must be shown.
9. Should deep links prefer Google Maps, Apple Maps, or a local app per country (DB Navigator, SBB, Citymapper)? A single Google Maps link is simplest.
10. Does Rumbo's future (any paid hosting, public instance) matter for this choice? Transitous forbids commercial use, so a public paid instance would need its own MOTIS.
