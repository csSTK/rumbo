import { describe, expect, it } from "vitest";
import { cheapTransportLinks, travelLinks, type TravelQuery } from "./travelLinks";

const flight: TravelQuery = {
  kind: "flight",
  from: { name: "München" },
  to: { name: "Porto Alegre" },
  depart_date: "2026-05-01",
  return_date: "2026-05-08",
  travellers: 2,
};
const stay: TravelQuery = {
  kind: "accommodation",
  place: { name: "Köln Altstadt" },
  check_in: "2026-05-01",
  check_out: "2026-05-03",
  travellers: 3,
};
const train: TravelQuery = {
  kind: "train",
  from: { name: "Zürich", lat: 47.37, lon: 8.54 },
  to: { name: "Wien", lat: 48.2, lon: 16.37 },
  depart_date: "2026-06-02",
};

const urls = (q: TravelQuery) => travelLinks(q).map((l) => l.url);

describe("travelLinks", () => {
  it("builds the exact flight link with encoded names and ISO dates", () => {
    expect(travelLinks(flight)).toEqual([
      {
        site: "google_flights",
        labelKey: "assistant:travel.site.google_flights",
        url: "https://www.google.com/travel/flights?q=Flights+from+M%C3%BCnchen+to+Porto+Alegre+on+2026-05-01+through+2026-05-08+for+2+passengers",
      },
    ]);
  });

  it("builds the exact accommodation links", () => {
    expect(urls(stay)).toEqual([
      "https://www.booking.com/searchresults.html?ss=K%C3%B6ln+Altstadt&checkin=2026-05-01&checkout=2026-05-03&group_adults=3&no_rooms=1",
      "https://www.google.com/travel/search?q=Hotels+in+K%C3%B6ln+Altstadt+from+2026-05-01+to+2026-05-03+for+3+guests",
      "https://www.trip.com/hotels/list?destName=K%C3%B6ln+Altstadt&checkin=2026-05-01&checkout=2026-05-03&adult=3&crn=1",
    ]);
  });

  it("builds train links: rome2rio by name and Google Maps transit by coordinates", () => {
    expect(urls(train)).toEqual([
      "https://www.rome2rio.com/map/Z%C3%BCrich/Wien",
      "https://www.google.com/maps/dir/?api=1&origin=47.37%2C8.54&destination=48.2%2C16.37&travelmode=transit",
    ]);
  });

  it("falls back to name-based Maps transit without coordinates and covers bus and ferry", () => {
    for (const kind of ["bus", "ferry"] as const) {
      expect(urls({ kind, from: { name: "A b" }, to: { name: "C" } })).toEqual([
        "https://www.rome2rio.com/map/A%20b/C",
        "https://www.google.com/maps/dir/?api=1&origin=A+b&destination=C&travelmode=transit",
      ]);
    }
  });

  it("omits optional parts without a return date, dates or travellers", () => {
    expect(urls({ kind: "flight", from: { name: "Berlin" }, to: { name: "Lisbon" } })).toEqual([
      "https://www.google.com/travel/flights?q=Flights+from+Berlin+to+Lisbon",
    ]);
    expect(urls({ kind: "flight", from: { name: "Berlin" }, to: { name: "Lisbon" }, depart_date: "2026-05-01" })).toEqual([
      "https://www.google.com/travel/flights?q=Flights+from+Berlin+to+Lisbon+on+2026-05-01",
    ]);
    expect(urls({ kind: "accommodation", place: { name: "Lisbon" } })).toEqual([
      "https://www.booking.com/searchresults.html?ss=Lisbon",
      "https://www.google.com/travel/search?q=Hotels+in+Lisbon",
      "https://www.trip.com/hotels/list?destName=Lisbon",
    ]);
  });

  it("puts one passenger in singular and ignores travellers for ground links", () => {
    expect(urls({ kind: "flight", from: { name: "Berlin" }, to: { name: "Lisbon" }, travellers: 1 })).toEqual([
      "https://www.google.com/travel/flights?q=Flights+from+Berlin+to+Lisbon+for+1+passenger",
    ]);
    expect(urls({ ...train, travellers: 4 })).toEqual(urls(train));
  });

  it("never builds a coordinate link from missing or null coordinates", () => {
    const partial = urls({ ...train, from: { name: "Zürich", lat: 47.37 }, to: { name: "Wien" } });
    const nulls = urls({
      ...train,
      from: { name: "Zürich", lat: null as unknown as number, lon: null as unknown as number },
      to: { name: "Wien", lat: 48.2, lon: 16.37 },
    });
    for (const [, maps] of [partial, nulls]) {
      expect(maps).toContain("origin=Z%C3%BCrich");
      expect(maps).toContain("destination=Wien");
      expect(maps).not.toContain("null");
    }
  });

  it("returns no links when a required place is missing or malformed", () => {
    expect(travelLinks({ kind: "flight", to: { name: "Lisbon" } })).toEqual([]);
    expect(travelLinks({ kind: "accommodation" })).toEqual([]);
    expect(travelLinks({ kind: "train", from: { name: "  " }, to: { name: "X" } })).toEqual([]);
  });

  it("drops invalid dates and traveller counts", () => {
    const all = urls({
      kind: "accommodation",
      place: { name: "Lisbon" },
      check_in: "05/01/2026",
      check_out: "2026-13-40",
      travellers: 0,
    });
    expect(all[0]).toBe("https://www.booking.com/searchresults.html?ss=Lisbon");
    expect(all[2]).toBe("https://www.trip.com/hotels/list?destName=Lisbon");
  });

  it("puts Trip.com third with only place, dates, adults and rooms", () => {
    const u = new URL(urls(stay)[2]);
    expect(u.origin + u.pathname).toBe("https://www.trip.com/hotels/list");
    expect([...u.searchParams.keys()].sort()).toEqual(["adult", "checkin", "checkout", "crn", "destName"]);
  });

  it("uses https only and no affiliate or tracking parameters", () => {
    const all = [flight, stay, train, { ...train, kind: "bus" as const }, { ...train, kind: "ferry" as const }].flatMap(urls);
    expect(all.length).toBeGreaterThan(5);
    for (const u of all) {
      expect(u.startsWith("https://")).toBe(true);
      expect(u).not.toMatch(/aid=|label=|utm_|affiliate|ref=|tag=|sid=/i);
    }
  });
});

describe("cheapTransportLinks", () => {
  const sp = { name: "São Paulo" };
  const ab = { name: "A&B" };
  const maps = "https://www.google.com/maps/dir/?api=1&origin=S%C3%A3o+Paulo&destination=A%26B&travelmode=transit";

  it("returns Rome2rio, Omio, FlixBus and Google Maps in order with the date", () => {
    const links = cheapTransportLinks({ from: sp, to: ab, date: "2026-07-03" });
    expect(links.map((l) => l.site)).toEqual(["rome2rio", "omio", "flixbus", "google_maps"]);
    expect(links.map((l) => l.labelKey)).toEqual([
      "assistant:travel.site.rome2rio",
      "assistant:travel.site.omio",
      "assistant:travel.site.flixbus",
      "assistant:travel.site.google_maps",
    ]);
    expect(links.map((l) => l.url)).toEqual([
      "https://www.rome2rio.com/map/S%C3%A3o%20Paulo/A%26B",
      "https://www.omio.com/?departure=S%C3%A3o+Paulo&arrival=A%26B&departure_date=2026-07-03",
      "https://shop.flixbus.com/search?departureCity=S%C3%A3o+Paulo&arrivalCity=A%26B&rideDate=03.07.2026",
      maps,
    ]);
  });

  it("omits the date params without or with an invalid date", () => {
    const expected = [
      "https://www.rome2rio.com/map/S%C3%A3o%20Paulo/A%26B",
      "https://www.omio.com/?departure=S%C3%A3o+Paulo&arrival=A%26B",
      "https://shop.flixbus.com/search?departureCity=S%C3%A3o+Paulo&arrivalCity=A%26B",
      maps,
    ];
    expect(cheapTransportLinks({ from: sp, to: ab }).map((l) => l.url)).toEqual(expected);
    expect(cheapTransportLinks({ from: sp, to: ab, date: "2026-02-30" }).map((l) => l.url)).toEqual(expected);
  });

  it("uses coordinates for Google Maps when both places have them", () => {
    const links = cheapTransportLinks({ from: train.from!, to: train.to! });
    expect(links[3].url).toBe(
      "https://www.google.com/maps/dir/?api=1&origin=47.37%2C8.54&destination=48.2%2C16.37&travelmode=transit",
    );
  });

  it("returns [] without both names", () => {
    expect(cheapTransportLinks({ from: sp, to: { name: " " } })).toEqual([]);
    expect(cheapTransportLinks({ from: { name: "" }, to: ab })).toEqual([]);
  });

  it("uses https only and no affiliate or tracking query keys", () => {
    for (const l of cheapTransportLinks({ from: sp, to: ab, date: "2026-07-03" })) {
      const u = new URL(l.url);
      expect(u.protocol).toBe("https:");
      for (const k of u.searchParams.keys()) expect(k).not.toMatch(/^(aid|affiliate|partner|utm_.*|ref|tag|sid|label)$/i);
    }
  });
});
