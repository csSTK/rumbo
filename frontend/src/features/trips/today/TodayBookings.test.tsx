import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import type { Day } from "../api";
import { TodayBookings } from "./TodayBookings";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, params, className }: { children: React.ReactNode; to: string; params?: Record<string, string>; className?: string }) => (
    <a href={to.replace(/\$(\w+)/g, (_, k: string) => params?.[k] ?? "")} className={className}>
      {children}
    </a>
  ),
}));

const TRIP = "t1";
const day = { id: "d1", trip_id: TRIP, position: 1, stops: [] } as unknown as Day;
const row = (id: string, type: string, starts_at: string | null, ends_at: string | null = null, extra = {}) => ({
  id, version: 1, deleted_at: null, trip_id: TRIP, stop_id: null, type, provider: `P-${id}`, confirmation_code: null,
  starts_at, ends_at, start_place_id: null, end_place_id: null, price_minor: null, currency: null, details: {},
  has_attachment: false, source: "manual", ...extra,
});
const put = async (...rows: Record<string, unknown>[]) => {
  for (const r of rows) await db.bookings.put(r as never);
};
const renderIt = () => render(<TodayBookings tripId={TRIP} day={day} date="2027-06-02" timeZone="Europe/Lisbon" />);

beforeEach(async () => {
  await db.clearAll();
  await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: "Portugal" } as never);
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:ticket"), revokeObjectURL: vi.fn() }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("TodayBookings Mine filter", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.setMeta("userId", "u1");
  });
  it("Mine keeps bookings for everyone and for me and remembers the choice", async () => {
    await put(
      row("all", "bus", "2027-06-02T06:00:00Z"),
      row("mine", "bus", "2027-06-02T07:00:00Z", null, { traveller_ids: ["u1"] }),
      row("bo", "bus", "2027-06-02T08:00:00Z", null, { traveller_ids: ["u2"] }),
    );
    const view = renderIt();
    await screen.findByText("P-bo");
    await userEvent.click(screen.getByRole("button", { name: "Mine" }));
    expect(screen.getByText("P-all")).toBeInTheDocument();
    expect(screen.getByText("P-mine")).toBeInTheDocument();
    expect(screen.queryByText("P-bo")).not.toBeInTheDocument();
    view.unmount();
    renderIt();
    expect(await screen.findByText("P-mine")).toBeInTheDocument();
    expect(screen.queryByText("P-bo")).not.toBeInTheDocument();
  });
  it("works offline with rows that predate travellers", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await put(row("old", "bus", "2027-06-02T06:00:00Z"), row("bo", "bus", "2027-06-02T08:00:00Z", null, { traveller_ids: ["u2"] }));
    renderIt();
    await userEvent.click(await screen.findByRole("button", { name: "Mine" }));
    expect(screen.getByText("P-old")).toBeInTheDocument();
    expect(screen.queryByText("P-bo")).not.toBeInTheDocument();
  });
});

describe("TodayBookings Mine filter without a known user", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(`rumbo:bookings-mine:${TRIP}`, "1");
  });
  afterEach(() => {
    localStorage.clear();
  });
  it("Mine shows a loading state instead of every booking until the user id is known", async () => {
    await put(row("all", "bus", "2027-06-02T06:00:00Z"), row("bo", "bus", "2027-06-02T08:00:00Z", null, { traveller_ids: ["u2"] }));
    const { container } = renderIt();
    await screen.findByRole("button", { name: "Mine" });
    expect(screen.queryByText("P-all")).not.toBeInTheDocument();
    expect(screen.queryByText("P-bo")).not.toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    await db.setMeta("userId", "u1");
    expect(await screen.findByText("P-all")).toBeInTheDocument();
    expect(screen.queryByText("P-bo")).not.toBeInTheDocument();
  });
});

describe("TodayBookings transport zones", () => {
  const trip = { start_place_id: "ham", end_place_id: "pek", details: { flight_number: "LH 720" } };
  beforeEach(async () => {
    localStorage.clear();
    await db.setMeta("userId", "u1");
    await db.places.bulkPut([
      { id: "ham", version: 1, deleted_at: null, name: "Hamburg", timezone: "Europe/Berlin" },
      { id: "pek", version: 1, deleted_at: null, name: "Beijing", timezone: "Asia/Shanghai" },
    ] as never[]);
  });
  afterEach(() => localStorage.clear());
  it("shows the arrival in the arrival place zone with +1, offline, and Mine hides others' flights", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await put(
      row("mine", "flight", "2027-06-01T16:40:00Z", "2027-06-02T02:55:00Z", { ...trip, traveller_ids: ["u1"] }),
      row("other", "flight", "2027-06-01T16:40:00Z", "2027-06-02T02:55:00Z", { ...trip, traveller_ids: ["u2"] }),
    );
    render(<TodayBookings tripId={TRIP} day={day} date="2027-06-02" timeZone="Asia/Shanghai" />);
    expect(await screen.findAllByText("Arrives 10:55 +1")).toHaveLength(2);
    await userEvent.click(screen.getByRole("button", { name: "Mine" }));
    expect(screen.getAllByText("Arrives 10:55 +1")).toHaveLength(1);
    expect(screen.queryByText("P-other")).not.toBeInTheDocument();
  });
});

describe("TodayBookings", () => {
  it("titles transport with its number and From and To", async () => {
    await db.places.bulkPut([
      { id: "p-lis", version: 1, deleted_at: null, name: "Lisboa", timezone: "Europe/Lisbon" },
      { id: "p-por", version: 1, deleted_at: null, name: "Porto", timezone: "Europe/Lisbon" },
    ] as never);
    await put(row("tr", "train", "2027-06-02T08:00:00Z", "2027-06-02T10:00:00Z", { start_place_id: "p-lis", end_place_id: "p-por", details: { train_number: "IC 521" } }));
    renderIt();
    expect(await screen.findByText("IC 521 · Lisboa → Porto")).toBeInTheDocument();
    expect(screen.queryByText("P-tr")).not.toBeInTheDocument();
  });

  it("lists today's bookings in time order with event labels, each opening the booking", async () => {
    await put(
      row("hotel", "accommodation", "2027-06-02T14:00:00Z", "2027-06-04T10:00:00Z"),
      row("bus", "bus", "2027-06-02T06:40:00Z"),
      row("other-day", "bus", "2027-06-09T06:40:00Z"),
    );
    renderIt();
    const list = await screen.findByRole("list", { name: "Today's bookings" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("P-bus");
    expect(items[0]).toHaveTextContent("Departs 07:40");
    expect(items[1]).toHaveTextContent("Check-in 15:00");
    expect(within(items[1]).getByRole("link")).toHaveAttribute("href", "/trips/t1/bookings/hotel");
  });

  it("shows the live status of a train and nothing for a booking without one", async () => {
    await put(row("train", "train", "2027-06-02T08:00:00Z", null, { details: { platform: "5" } }), row("bus", "bus", "2027-06-02T09:00:00Z"));
    await db.transport_status.put({
      id: "ts1", version: 1, deleted_at: null, booking_id: "train", trip_id: TRIP, status: "delayed", delay_minutes: 12,
      departure_platform: "7", fetched_at: new Date().toISOString(),
    } as never);
    renderIt();
    const group = await screen.findByRole("group", { name: "Live status" });
    expect(group).toHaveTextContent("+12 min");
    expect(group).toHaveTextContent("Platform 7 (changed)");
    expect(screen.getAllByRole("group", { name: "Live status" })).toHaveLength(1);
  });

  it("shows the live status of an overnight train that is still running today", async () => {
    await put(row("night", "train", "2027-06-01T22:00:00Z", "2027-06-03T05:00:00Z", { details: {} }));
    await db.transport_status.put({
      id: "ts-night", version: 1, deleted_at: null, booking_id: "night", trip_id: TRIP, status: "delayed", delay_minutes: 15,
      departure_platform: null, fetched_at: new Date().toISOString(),
    } as never);
    renderIt();
    expect(await screen.findByText("In progress")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Live status" })).toHaveTextContent("+15 min");
  });

  it("shows a multi-day stay covering today", async () => {
    await put(row("camp", "campsite", "2027-06-01T14:00:00Z", "2027-06-04T09:00:00Z"));
    renderIt();
    expect(await screen.findByText("Staying")).toBeInTheDocument();
  });

  it("opens a stored ticket offline from the device", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetchMock = vi.fn(() => Promise.reject(new TypeError("offline")));
    vi.stubGlobal("fetch", fetchMock);
    await put(row("train", "train", "2027-06-02T08:00:00Z", null, { has_attachment: true }), row("bus", "bus", "2027-06-02T09:00:00Z"));
    await db.attachments.put({ booking_id: "train", trip_id: TRIP, version: 1, type: "image/png", size: 3 } as never);
    await db.attachment_files.put({ booking_id: "train", data: new Uint8Array([1, 2, 3]).buffer } as never);
    renderIt();
    const buttons = await screen.findAllByRole("button", { name: /ticket/i });
    expect(buttons).toHaveLength(1); // only the booking with a stored ticket
    await userEvent.click(buttons[0]);
    expect(await screen.findByRole("img", { name: "Ticket" })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("stored ticket versions online", () => {
    const store = async (version: number) => {
      await db.attachments.put({ booking_id: "train", trip_id: TRIP, version, type: "image/png", size: 3 } as never);
      await db.attachment_files.put({ booking_id: "train", data: new Uint8Array([1, 2, 3]).buffer } as never);
    };
    it("uses the stored ticket without a request when only another field was edited (version 5, attachment_version 2)", async () => {
      const fetchMock = vi.fn(() => Promise.reject(new TypeError("no request expected")));
      vi.stubGlobal("fetch", fetchMock);
      await put(row("train", "train", "2027-06-02T08:00:00Z", null, { has_attachment: true, version: 5, attachment_version: 2 }));
      await store(2);
      renderIt();
      await userEvent.click(await screen.findByRole("button", { name: /ticket/i }));
      expect(await screen.findByRole("img", { name: "Ticket" })).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it("fetches again when the attachment version is newer than the stored file", async () => {
      const fetchMock = vi.fn(() => Promise.resolve(new Response(new Uint8Array([120]), { headers: { "Content-Type": "image/png" } })));
      vi.stubGlobal("fetch", fetchMock);
      await put(row("train", "train", "2027-06-02T08:00:00Z", null, { has_attachment: true, version: 5, attachment_version: 3 }));
      await store(2);
      renderIt();
      await userEvent.click(await screen.findByRole("button", { name: /ticket/i }));
      expect(await screen.findByRole("img", { name: "Ticket" })).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("shows an empty state when nothing is booked today", async () => {
    await put(row("other-day", "bus", "2027-06-09T06:40:00Z"));
    renderIt();
    expect(await screen.findByText("No bookings today.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Today's bookings" })).not.toBeInTheDocument();
  });
});
