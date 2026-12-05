import { describe, expect, it } from "vitest";
import type { Booking } from "../../bookings/api";
import { todaysBookings } from "./bookingEvents";

function booking(id: string, type: string, starts_at: string | null, ends_at: string | null = null): Booking {
  return {
    id, version: 1, trip_id: "t", stop_id: null, type, provider: id, confirmation_code: null, starts_at, ends_at,
    start_place_id: null, end_place_id: null, price_minor: null, currency: null, details: {}, has_attachment: false,
    source: "manual",
  };
}
const Lisbon = "Europe/Lisbon"; // UTC+1 in summer
const rows = (bs: Booking[], date = "2027-06-02", zone: string | null = Lisbon) =>
  todaysBookings(bs, date, zone).map((r) => [r.booking.id, r.label]);

describe("todaysBookings", () => {
  it("labels check-in, check-out and departures with the time in the Today zone, in time order", () => {
    expect(
      rows([
        booking("hotel", "accommodation", "2027-06-02T14:00:00Z", "2027-06-04T10:00:00Z"), // 15:00
        booking("bus", "bus", "2027-06-02T06:40:00Z"), // 07:40
        booking("prev", "accommodation", "2027-06-01T14:00:00Z", "2027-06-02T10:00:00Z"), // out 11:00
      ]),
    ).toEqual([
      ["bus", "Departs 07:40"],
      ["prev", "Check-out 11:00"],
      ["hotel", "Check-in 15:00"],
    ]);
  });

  it("shows a stay covering today without a time, ahead of timed entries", () => {
    expect(
      rows([
        booking("camp", "campsite", "2027-06-01T14:00:00Z", "2027-06-04T09:00:00Z"),
        booking("train", "train", "2027-06-02T08:00:00Z", "2027-06-02T10:30:00Z"),
      ]),
    ).toEqual([
      ["camp", "Staying"],
      ["train", "Departs 09:00 · Arrives 11:30"],
    ]);
  });

  it("uses the Today zone at the day boundary", () => {
    const bs = [
      booking("late", "flight", "2027-06-01T22:30:00Z"), // Lisbon 23:30 on 1 June
      booking("early", "flight", "2027-06-01T23:30:00Z"), // Lisbon 00:30 on 2 June
      booking("next", "flight", "2027-06-02T23:30:00Z"), // Lisbon 00:30 on 3 June
    ];
    // Without arrival times "late" counts as in progress for 24 h after departure (rumbo-11y.150).
    expect(rows(bs, "2027-06-02")).toEqual([
      ["late", "In progress"],
      ["early", "Departs 00:30"],
    ]);
    expect(rows(bs, "2027-06-01")).toEqual([["late", "Departs 23:30"]]);
  });

  it("covers arrival of an overnight trip, rentals and other types, and skips undated or other-day ones", () => {
    expect(
      rows([
        booking("ferry", "ferry", "2027-06-01T21:00:00Z", "2027-06-02T06:00:00Z"),
        booking("car", "car_rental", "2027-06-02T09:00:00Z", "2027-06-05T09:00:00Z"),
        booking("tour", "activity", "2027-06-02T11:00:00Z"),
        booking("none", "other", null),
        booking("gone", "other", "2027-06-09T11:00:00Z"),
      ]),
    ).toEqual([
      ["ferry", "Arrives 07:00"],
      ["car", "Pick-up 10:00"],
      ["tour", "Starts 12:00"],
    ]);
  });

  it("lists a train that started before the day and is still running (ends today or later) as in progress", () => {
    const bs = [
      booking("night-ends-today", "train", "2027-06-01T22:00:00Z", "2027-06-02T05:00:00Z"), // Lisbon 23:00 on 1 June, arrives 06:00
      booking("night-ends-later", "train", "2027-06-01T22:00:00Z", "2027-06-03T05:00:00Z"),
      booking("ended-before", "train", "2027-06-01T08:00:00Z", "2027-06-01T10:00:00Z"),
    ];
    expect(rows(bs)).toEqual([
      ["night-ends-later", "In progress"], // no start time: listed first, like stays
      ["night-ends-today", "Arrives 06:00"],
    ]);
  });

  it("lists a departure without arrival time as in progress for 24 h after departure", () => {
    const bs = [booking("no-arrival", "train", "2027-06-01T21:00:00Z", null)]; // Lisbon 22:00 on 1 June, window ends 22:00 on 2 June
    expect(rows(bs, "2027-06-01")).toEqual([["no-arrival", "Departs 22:00"]]);
    expect(rows(bs, "2027-06-02")).toEqual([["no-arrival", "In progress"]]);
    expect(rows(bs, "2027-06-03")).toEqual([]);
  });

  it("does not extend a non-transport booking without end time past its start day", () => {
    const tour = booking("tour-night", "activity", "2027-06-01T21:00:00Z", null); // Lisbon 22:00 on 1 June
    expect(rows([tour], "2027-06-01")).toEqual([["tour-night", "Starts 22:00"]]);
    expect(rows([tour], "2027-06-02")).toEqual([]);
  });

  it("does not list a departure without arrival time from two days before", () => {
    const bs = [booking("old", "train", "2027-05-31T21:00:00Z", null)];
    expect(rows(bs, "2027-06-02")).toEqual([]);
  });

  it("ends the 24 h window at midnight when the departure is exactly at midnight in the Today zone", () => {
    const bs = [booking("mid", "bus", "2027-05-31T23:00:00Z", null)]; // Lisbon 00:00 on 1 June, window ends at midnight 2 June
    expect(rows(bs, "2027-06-02")).toEqual([]);
    expect(rows(bs, "2027-06-01")).toEqual([["mid", "Departs 00:00"]]);
  });

  it("falls back to the device zone when the day has none", () => {
    expect(rows([booking("x", "bus", "2027-06-02T10:00:00Z")], "2027-06-02", null).length).toBe(1);
  });
});

describe("todaysBookings transport in place zones", () => {
  const places = new Map([
    ["ham", { name: "Hamburg", timezone: "Europe/Berlin" }],
    ["pek", { name: "Beijing", timezone: "Asia/Shanghai" }],
  ]);
  const flight = { ...booking("lh", "flight", "2027-06-01T16:40:00Z", "2027-06-02T02:55:00Z"), start_place_id: "ham", end_place_id: "pek" };
  it("shows the departure in the start zone and the arrival in the arrival zone with +1", () => {
    // The Today zone (Lisbon) is ignored for both ends.
    expect(todaysBookings([flight], "2027-06-01", "Europe/Lisbon", places).map((r) => r.label)).toEqual(["Departs 18:40"]);
    expect(todaysBookings([flight], "2027-06-02", "Asia/Shanghai", places).map((r) => r.label)).toEqual(["Arrives 10:55 +1"]);
  });
  it("shows a long train as in progress between departure and arrival dates", () => {
    const train = { ...booking("tr", "train", "2027-06-01T16:40:00Z", "2027-06-03T02:55:00Z"), start_place_id: "ham", end_place_id: "pek" };
    expect(todaysBookings([train], "2027-06-02", "Asia/Shanghai", places).map((r) => r.label)).toEqual(["In progress"]);
  });
});

describe("todaysBookings booking zone", () => {
  it("uses the booking's own time zone over the Today zone", () => {
    const tokyo = { ...booking("jp", "bus", "2027-06-02T15:30:00Z"), timezone: "Asia/Tokyo" }; // 00:30 on Jun 3 in Tokyo
    expect(rows([tokyo], "2027-06-03")).toEqual([["jp", "Departs 00:30"]]);
    expect(rows([tokyo], "2027-06-02")).toEqual([]);
  });
});
