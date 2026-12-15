# Feature ideas from competitor research (2026-11-28)

Features that other trip-planning apps have, or that users ask for, which Rumbo does not have yet. Booking, affiliate and live-price features are left out (Rumbo is not a business, see `HANDOFF.md`). Each item says where the idea comes from.

## Road trippers

1. **Overnight spots for campers and vans.** Free and paid places to park overnight, with services (water, waste dump, power), shown along the route. Park4night is the reference in Europe. Open data: OSM `tourism=caravan_site` and `amenity=sanitary_dump_station` via the existing Overpass adapter. Today Rumbo only has campsites.
2. **Environmental zones and vignettes on the route.** Warn when a leg crosses a low-emission zone (German Umweltzone, Paris Crit'Air, Milan Area B) and say which sticker is needed. Park4night shows these zones; fits next to the existing tolls.
3. **Vehicle limits and road warnings.** Height, weight and width for campers, plus warnings for unpaved roads or ferries on a leg. Roadtrippers routes by RV size; Furkot warns about unpaved and toll roads. ORS supports HGV profile parameters.
4. **Fuel and charging cost per trip.** Consumption × distance × fuel price as a budget estimate (Furkot tracks cost per km).
5. **Non-stop days and automatic overnight suggestions.** "Drive Munich → Porto in 3 days, max 6 h per day" suggests where to sleep each night (Furkot, without AI).

## Backpackers

6. **Entry rules per country.** Visa need for your passport, passport validity rule, currency, power plug, emergency number, tipping. Shown on Today and checked against the documents vault (it would also catch the passport expiry gap found in the 2026-11-28 audit). Several AI planners have been caught giving wrong visa advice, so this should come from curated data, not the LLM.
7. **Price level per stay.** Rough cheap / mid / expensive daily cost per country or city, used for the daily budget and AI drafts (open data, no affiliate link).
8. **Cheaper transport between stays.** A Google Maps / Rome2Rio deep link on every leg between stays (bus, train, ferry), like the existing "Take transit" link for city trips.

## City trips

9. **Opening hours shown and checked against the plan.** Opening hours already come from Overpass for POIs. Show them on stops and warn about "closed on Monday" or "arriving after closing". HANDOFF promises "closed venues" checks; not confirmed to work for all stops.
10. **Tickets and time slots on stops.** Mark a stop as "ticket booked 10:30", attach the QR code and keep it offline. Bookings already support attachments; this links them to a stop's time.
11. **Rainy-day alternatives.** When the forecast shows rain, the day view offers indoor stops nearby (museums, markets). The weather feature already exists.

## Planning and AI (Rumbo's main selling point)

12. **Every AI suggestion is checked against real data.** Each place the AI names is matched to a real geocoder or OSM result, unknown places are flagged, and the card shows its source. Trust is the biggest complaint about AI planners: a CNBC report cites a Booking.com survey where only 35% fully trust AI output, and Layla once put the Eiffel Tower in Beijing. Rumbo's feasibility checks are a head start.
13. **Import an itinerary from text or a link.** Paste a blog post, a ChatGPT plan or a note and get stays and stops back to review before saving (same review pattern as email import). Many users plan in ChatGPT first, then retype everything.
14. **Day-by-day and place-by-place views.** The main Stippl complaint on Product Hunt is its rigid place-by-place view. Rumbo has both, but the audit showed the stays/days model is confusing, so this is the audit's Epic 2 fix rather than a new feature.
15. **Trip templates and duplicating a trip.** Already planned as `rumbo-ypp`.

## Group and on-trip

16. **Invite by link.** One shareable "join this trip" link instead of email-only invites (also a Stippl complaint; email invites depend on working SMTP).
17. **Reminders.** "Check in for your flight" 24 h before, "Leave for the station in 40 min", check-out time on the last lodging morning. TripIt Pro's best-known features are check-in reminders and "Go Now". Rumbo already has Web Push and the worker.
18. **Visited places and a "where I've been" map.** Countries and places from past trips on one map, plus trip stats (km driven, nights, countries). Polarsteps' core appeal. Optional location tracking while the app is open fits the iOS PWA limits.
19. **A trip video or reel from the story.** Polarsteps and Stippl both offer one. Lower priority; the printable story covers most of it.

## Recommended next

- **Biggest value for the three niches:** 1 (overnight spots), 6 (entry rules), 9 (opening hours checked).
- **What makes the AI stand out:** 12 (AI suggestions checked against real places), 13 (import from text).
- **Cheap, because the infrastructure exists:** 17 (reminders), 16 (invite link).

Open decisions before scoping (ask, don't guess): where entry rules data comes from and how it is kept current; invite links (expiry, role, revoke) and their security rules.

## Sources

- Stippl reviews on Product Hunt: https://www.producthunt.com/products/stippl/reviews
- Stippl vs Wanderlog (Stippl blog): https://docs.stippl.io/blog/stippl-vs-wanderlog
- Wanderlog mobile app: https://wanderlog.com/trip-planner-mobile-app
- Wanderlog on Trustpilot: https://de.trustpilot.com/review/wanderlog.com
- Roadtrippers RV route planner: https://roadtrippers.com/rv-route-planner/
- Roadtrippers, best RV trip planners: https://roadtrippers.com/magazine/best-rv-trip-planners/
- Furkot help: https://help.furkot.com/
- park4night on the App Store: https://apps.apple.com/app/id430946556
- TripIt travel alerts: https://help.tripit.com/en/support/solutions/articles/103000063296-travel-alerts
- Polarsteps: https://www.polarsteps.com/
- CNBC, AI travel planners and trust: https://www.cnbc.com/2026/03/11/ai-travel-planners-tourism-popularity-trust-hallucinations.html
- Squamish Chief, bad AI travel advice: https://www.squamishchief.com/highlights/bad-travel-advice-from-ai-from-bogus-bars-to-visa-fails-12868919
- Mindtrip vs Layla: https://bestaifortravelplanning.com/mindtrip-vs-layla/
