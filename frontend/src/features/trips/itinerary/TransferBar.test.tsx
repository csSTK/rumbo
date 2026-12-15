import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Booking } from "../../bookings/api";
import type { TransportRow } from "../../bookings/transport";
import { renderWithI18n } from "../../../test/renderWithI18n";
import type { PlaceBrief } from "../api";
import type { Day } from "../api";
import { TransferBar, transferItems, type TransferItem } from "./TransferBar";

const place = (id: string, name: string): PlaceBrief => ({ id, name, latitude: 0, longitude: 0, country_code: "DE", timezone: null });
const defaults = { from: place("h", "Hamburg"), to: place("b", "Beijing"), date: "2027-06-01" };
const booking = { id: "b1", type: "flight" } as Booking;
const row = (role: TransportRow["role"], localTime: string, dayOffset: number): TransportRow => ({
  booking, role, localTime, zone: null, dayOffset, number: "LH 720", fromName: "Hamburg", toName: "Beijing",
});
const days = [0, 1, 2].map((p) => ({ id: `d${p}`, position: p }) as Day);
const bookingOf = (id: string, type = "flight") => ({ id, type }) as Booking;
const rowOf = (b: Booking, role: TransportRow["role"], localTime: string, dayOffset: number, number: string | null = null): TransportRow => ({
  booking: b, role, localTime, zone: null, dayOffset, number, fromName: null, toName: null,
});
const flight: TransferItem = { booking, date: "2027-06-01", departs: row("departs", "18:40", 0), arrives: row("arrives", "10:55", 1) };

describe("TransferBar", () => {
  it("shows mode, date and local times with +1 for a next-day arrival", async () => {
    await renderWithI18n(<TransferBar items={[flight]} defaults={defaults} canEdit onAdd={vi.fn()} />);
    const bar = screen.getByRole("group", { name: "Transfer from Hamburg to Beijing" });
    expect(within(bar).getByText(/Flight LH 720/)).toBeInTheDocument();
    expect(within(bar).getByText("06/01/2027")).toBeInTheDocument();
    expect(within(bar).getByText(/Departs 18:40/)).toBeInTheDocument();
    expect(within(bar).getByText(/Arrives 10:55 \+1/)).toBeInTheDocument();
    expect(within(bar).queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows a warning bar without transport and Add opens Add transport with the gap defaults", async () => {
    const onAdd = vi.fn();
    await renderWithI18n(<TransferBar items={[]} defaults={defaults} canEdit onAdd={onAdd} />);
    const bar = screen.getByRole("group", { name: "Transfer from Hamburg to Beijing" });
    expect(bar).toHaveTextContent("No transport booked from Hamburg to Beijing");
    await userEvent.click(within(bar).getByRole("button", { name: "Add transport from Hamburg to Beijing" }));
    expect(onAdd).toHaveBeenCalledWith(defaults);
  });

  it("gives a viewer the warning without an Add button", async () => {
    await renderWithI18n(<TransferBar items={[]} defaults={defaults} canEdit={false} onAdd={vi.fn()} />);
    expect(screen.getByText(/No transport booked/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("marks the missing-transport warning with an icon and a Warning prefix, not by colour alone", async () => {
    await renderWithI18n(<TransferBar items={[]} defaults={defaults} canEdit={false} />);
    const text = screen.getByText(/No transport booked/).closest("p");
    expect(text).toHaveTextContent("Warning: No transport booked from Hamburg to Beijing");
    expect(text?.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("marks the warning in German", async () => {
    await renderWithI18n(<TransferBar items={[]} defaults={defaults} canEdit={false} />, { language: "de" });
    expect(screen.getByText(/Kein Transport/).closest("p")).toHaveTextContent("Warnung: Kein Transport von Hamburg nach Beijing gebucht");
  });

  it("is worded in German", async () => {
    await renderWithI18n(<TransferBar items={[flight]} defaults={defaults} canEdit />, { language: "de" });
    expect(screen.getByText(/Flug LH 720/)).toBeInTheDocument();
    expect(screen.getByText(/Ankunft 10:55 \+1/)).toBeInTheDocument();
  });
});

describe("TransferBar cheap transport", () => {
  it("shows the four links with the stay names and the date below a booked transfer", async () => {
    await renderWithI18n(<TransferBar items={[flight]} defaults={defaults} canEdit cheapTransport={{ date: "2027-06-02" }} />);
    const bar = screen.getByRole("group", { name: "Transfer from Hamburg to Beijing" });
    const links = within(bar).getByRole("group", { name: "Cheap transport from Hamburg to Beijing" });
    expect(within(links).getAllByRole("link").map((l) => l.textContent?.replace(/\(opens in a new tab\)/, "").trim())).toEqual(["Rome2rio", "Omio", "FlixBus", "Google Maps"]);
    expect(within(links).getByRole("link", { name: /Omio/ }).getAttribute("href")).toContain("departure=Hamburg&arrival=Beijing&departure_date=2027-06-02");
    expect(bar.querySelector(".transfer__list")?.compareDocumentPosition(links)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("shows the links next to the missing-transport warning and Add button", async () => {
    await renderWithI18n(<TransferBar items={[]} defaults={defaults} canEdit onAdd={vi.fn()} cheapTransport={{ date: null }} />);
    expect(screen.getByRole("button", { name: "Add transport from Hamburg to Beijing" })).toBeInTheDocument();
    const omio = screen.getByRole("link", { name: /Omio/ });
    expect(omio.getAttribute("href")).not.toContain("departure_date");
    expect(omio).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("encodes place names in the links", async () => {
    const odd = { ...defaults, from: place("a", "São Paulo & Co"), to: place("b", "Zürich") };
    await renderWithI18n(<TransferBar items={[]} defaults={odd} canEdit={false} cheapTransport={{ date: null }} />);
    expect(screen.getByRole("link", { name: /Rome2rio/ })).toHaveAttribute("href", "https://www.rome2rio.com/map/S%C3%A3o%20Paulo%20%26%20Co/Z%C3%BCrich");
  });

  it("shows no links without the cheapTransport prop or without both places", async () => {
    const { rerender } = await renderWithI18n(<TransferBar items={[]} defaults={defaults} canEdit={false} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    rerender(<TransferBar items={[]} defaults={{ ...defaults, to: null }} canEdit={false} cheapTransport={{ date: null }} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("words the links in German", async () => {
    await renderWithI18n(<TransferBar items={[]} defaults={defaults} canEdit={false} cheapTransport={{ date: null }} />, { language: "de" });
    expect(screen.getByText("Günstigen Transport finden")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Günstiger Transport von Hamburg nach Beijing" })).toBeInTheDocument();
  });
});

describe("transferItems", () => {
  const a = bookingOf("a");
  const b = bookingOf("b", "train");

  it("groups the departs and arrives rows of one booking into one item with the departure date", () => {
    const items = transferItems(
      [
        { day: days[0], row: rowOf(a, "departs", "18:40", 0, "LH 720") },
        { day: days[0], row: rowOf(a, "overnight", "18:40", 0, "LH 720") },
        { day: days[1], row: rowOf(a, "arrives", "10:55", 1, "LH 720") },
      ],
      days,
      "2027-06-01",
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ booking: a, date: "2027-06-01", departs: { localTime: "18:40" }, arrives: { localTime: "10:55", dayOffset: 1 } });
  });

  it("keeps an overnight-only booking as an item without times, dated by its first day on the gap", () => {
    const items = transferItems([{ day: days[1], row: rowOf(a, "overnight", "18:40", 1) }, { day: days[2], row: rowOf(a, "overnight", "18:40", 2) }], days, "2027-06-01");
    expect(items).toEqual([{ booking: a, date: "2027-06-02" }]);
  });

  it("lists two bookings of the gap in trip order", () => {
    const items = transferItems(
      [
        { day: days[0], row: rowOf(a, "departs", "08:00", 0) },
        { day: days[1], row: rowOf(b, "departs", "09:00", 0) },
        { day: days[1], row: rowOf(b, "arrives", "11:00", 0) },
      ],
      days,
      "2027-06-01",
    );
    expect(items.map((i) => [i.booking.id, i.date, i.arrives?.localTime])).toEqual([["a", "2027-06-01", undefined], ["b", "2027-06-02", "11:00"]]);
  });

  it("keeps the departure date when the arrives row comes first", () => {
    const items = transferItems([{ day: days[1], row: rowOf(a, "arrives", "07:30", 0) }, { day: days[0], row: rowOf(a, "departs", "08:00", 0) }], days, "2027-06-01");
    expect(items[0].date).toBe("2027-06-01");
  });

  it("dates a booking that spans the gap with only its arrival by the arrival day", () => {
    const items = transferItems([{ day: days[2], row: rowOf(a, "arrives", "07:30", 2) }], days, "2027-06-01");
    expect(items).toEqual([{ booking: a, date: "2027-06-03", arrives: expect.objectContaining({ localTime: "07:30" }) }]);
  });

  it("has no dates without trip dates", () => {
    expect(transferItems([{ day: days[0], row: rowOf(a, "departs", "08:00", 0) }], days, null)[0].date).toBeNull();
  });
});
