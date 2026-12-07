import { transitUrl } from "../trips/today/pickToday";

/** A place in a travel query: a name, plus coordinates when the assistant knows them. */
export interface TravelPlace {
  name: string;
  lat?: number;
  lon?: number;
}

/**
 * What the assistant's `search_travel` tool stores for a search. Dates are ISO (YYYY-MM-DD).
 * `from`/`to` for flight, train, bus and ferry; `place`, `check_in`, `check_out` for accommodation.
 */
export interface TravelQuery {
  kind: "flight" | "train" | "bus" | "ferry" | "accommodation";
  from?: TravelPlace;
  to?: TravelPlace;
  place?: TravelPlace;
  depart_date?: string;
  return_date?: string;
  check_in?: string;
  check_out?: string;
  travellers?: number;
}

export interface TravelLink {
  site: "google_flights" | "booking" | "google_hotels" | "trip_com" | "rome2rio" | "google_maps";
  labelKey: string;
  url: string;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isoDate(value: string | undefined): string | null {
  const m = value ? ISO_DATE.exec(value) : null;
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  const ok = date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
  return ok ? (value as string) : null;
}

function name(place: TravelPlace | undefined): string | null {
  const n = typeof place?.name === "string" ? place.name.trim() : "";
  return n ? n : null;
}

function count(n: number | undefined): number | null {
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 30 ? n : null;
}

function isCoord(n: number | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function link(site: TravelLink["site"], url: string): TravelLink {
  return { site, labelKey: `assistant:travel.site.${site}`, url };
}

function query(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

function flights(q: TravelQuery): TravelLink[] {
  const from = name(q.from);
  const to = name(q.to);
  if (!from || !to) return [];
  const depart = isoDate(q.depart_date);
  const back = depart ? isoDate(q.return_date) : null;
  const guests = count(q.travellers);
  let text = `Flights from ${from} to ${to}`;
  if (depart) text += ` on ${depart}`;
  if (back) text += ` through ${back}`;
  if (guests) text += ` for ${guests} ${guests === 1 ? "passenger" : "passengers"}`;
  return [link("google_flights", `https://www.google.com/travel/flights?${query({ q: text })}`)];
}

function accommodation(q: TravelQuery): TravelLink[] {
  const place = name(q.place);
  if (!place) return [];
  const checkIn = isoDate(q.check_in);
  const checkOut = checkIn ? isoDate(q.check_out) : null;
  const guests = count(q.travellers);

  const booking: Record<string, string> = { ss: place };
  if (checkIn) booking.checkin = checkIn;
  if (checkOut) booking.checkout = checkOut;
  if (guests) {
    booking.group_adults = String(guests);
    booking.no_rooms = "1";
  }

  let text = `Hotels in ${place}`;
  if (checkIn && checkOut) text += ` from ${checkIn} to ${checkOut}`;
  if (guests) text += ` for ${guests} guests`;

  const trip: Record<string, string> = { destName: place };
  if (checkIn) trip.checkin = checkIn;
  if (checkOut) trip.checkout = checkOut;
  if (guests) {
    trip.adult = String(guests);
    trip.crn = "1";
  }

  return [
    link("booking", `https://www.booking.com/searchresults.html?${query(booking)}`),
    link("google_hotels", `https://www.google.com/travel/search?${query({ q: text })}`),
    link("trip_com", `https://www.trip.com/hotels/list?${query(trip)}`),
  ];
}

/** Train, bus and ferry links: Rome2rio and Google Maps transit take no traveller count, so `travellers` is ignored here. */
function ground(q: TravelQuery): TravelLink[] {
  const from = name(q.from);
  const to = name(q.to);
  if (!from || !to || !q.from || !q.to) return [];
  const rome2rio = `https://www.rome2rio.com/map/${encodeURIComponent(from)}/${encodeURIComponent(to)}`;
  const byCoords =
    isCoord(q.from.lat) && isCoord(q.from.lon) && isCoord(q.to.lat) && isCoord(q.to.lon)
      ? transitUrl({ latitude: q.from.lat, longitude: q.from.lon }, { latitude: q.to.lat, longitude: q.to.lon })
      : null;
  const maps = byCoords ?? `https://www.google.com/maps/dir/?${query({ api: "1", origin: from, destination: to, travelmode: "transit" })}`;
  return [link("rome2rio", rome2rio), link("google_maps", maps)];
}

/**
 * Prefilled search links on booking sites for a travel query. Pure and offline: no affiliate or
 * tracking parameters, only places, dates and the traveller count. Trip.com is used for hotels
 * (destName search); Trainline and Omio (and Trip.com for flights and trains) are left out because
 * they need station or IATA codes. Returns [] when a required place is missing.
 */
export function travelLinks(q: TravelQuery): TravelLink[] {
  if (q.kind === "flight") return flights(q);
  if (q.kind === "accommodation") return accommodation(q);
  return ground(q);
}
