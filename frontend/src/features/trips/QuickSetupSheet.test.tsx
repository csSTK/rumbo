import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../shared/offline/db";
import { planStayFill } from "./stayFill";
import { readDays, readStays, readTrip } from "./local";
import { computeReadiness, nightDays } from "./plan/readiness";
import { QuickSetupSheet } from "./QuickSetupSheet";
import { seedTrip, T } from "./quickSetupTestSeed";
import { journalRow, mediaResponse } from "./day/dayContentTestSeed";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const FARO = { id: "p-faro", name: "Faro", longitude: -7.9, latitude: 37, address: null, country_code: "PT", timezone: null, category: "city" };

function mount(onClose = vi.fn(), onDone = vi.fn(), photos: Record<string, number> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      url.startsWith("/api/places/search")
        ? Promise.resolve(Response.json([FARO]))
        : Promise.resolve(mediaResponse(url, photos) ?? Response.json({ code: "not_found", message: "no" }, { status: 404 })),
    ),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <QuickSetupSheet tripId={T} onClose={onClose} onDone={onDone} />
    </QueryClientProvider>,
  );
  return { onClose, onDone, fetchMock: vi.mocked(fetch) };
}

const row = async (place: string) => (await screen.findByText(place)).closest("li") as HTMLElement;
const menuItem = async (place: string, item: string) => {
  await userEvent.click(await screen.findByRole("button", { name: `More actions for ${place}` }));
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
};
const summary = async () => (await readStays(db, T)).map((s) => [s.place.name, s.nights, s.days.length]);
const queued = async () => (await db.outbox.toArray()).map((e) => [e.table, e.id]);

describe("QuickSetupSheet", () => {
  it("lists the places with nights and date ranges in the trip's dates", async () => {
    await seedTrip();
    mount();
    const lisbon = await row("Lisbon");
    expect(within(lisbon).getByRole("group", { name: "Nights in Lisbon" })).toHaveTextContent("2");
    expect(lisbon).toHaveTextContent(/Dec 1/);
    expect(lisbon).toHaveTextContent(/Dec 2/);
    expect(await row("Porto")).toHaveTextContent(/Dec 3/);
    expect(screen.getByText("All 3 nights placed")).toBeInTheDocument();
  });

  it("counts the same nights as the readiness line (the last day is a departure day)", async () => {
    await seedTrip();
    mount();
    await screen.findByText("All 3 nights placed");
    const days = await readDays(db, T);
    const readiness = computeReadiness({ days, stays: await readStays(db, T), transport: new Map(), origin: null, startDate: "2026-12-01" });
    expect(days).toHaveLength(4);
    expect(readiness.nights).toBe(3);
    expect(nightDays(days)).toHaveLength(readiness.nights);
    expect(screen.getByText(`All ${readiness.nights} nights placed`)).toBeInTheDocument();
  });

  it("shows only the number of nights without a start date", async () => {
    await seedTrip("owner", { dated: false });
    mount();
    const lisbon = await row("Lisbon");
    expect(lisbon).toHaveTextContent("2 nights");
    expect(lisbon.textContent).not.toMatch(/Dec/);
  });

  it("changes nights through the local store without any API call and shifts later dates", async () => {
    await seedTrip();
    const { fetchMock } = mount();
    await userEvent.click(await screen.findByRole("button", { name: "More nights in Lisbon" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 3, 3], ["Porto", 2, 2]]));
    await vi.waitFor(async () => expect(await row("Porto")).toHaveTextContent(/Dec 4/));
    expect((await readDays(db, T)).length).toBe(5);
    expect((await readTrip(db, T)).trip?.end_date).toBe("2026-12-05");
    expect(await queued()).toContainEqual(["stays", "A"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("counts five quick taps on More nights without waiting for a re-render", async () => {
    await seedTrip();
    mount();
    const more = await screen.findByRole("button", { name: "More nights in Lisbon" });
    for (let i = 0; i < 5; i++) fireEvent.click(more);
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 7, 7], ["Porto", 2, 2]]));
  });

  it("adds a place from the stay search through the local store, like the stay list", async () => {
    await seedTrip("owner", { planned: false });
    const { fetchMock } = mount();
    const before = await readDays(db, T);
    const expected = planStayFill({
      days: before.map((d) => ({ id: d.id, stay_id: d.stay_id ?? null })),
      stays: [],
      nights: 2,
      dated: true,
      travel: new Set(),
    });
    await userEvent.type(await screen.findByRole("searchbox", { name: "Search a place to stay" }), "faro");
    const nights = screen.getByRole("spinbutton", { name: "Nights" });
    await userEvent.clear(nights);
    await userEvent.type(nights, "2");
    await userEvent.click(await screen.findByRole("button", { name: "Add Faro as a stay" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Faro", 2, 2]]));
    const after = await readDays(db, T);
    expect(after.filter((d) => d.stay_id).map((d) => d.id)).toEqual(expected.fill);
    expect(after).toHaveLength(4);
    const searches = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("/api/places/search"));
    expect(searches.length).toBeGreaterThan(0);
    expect(searches.every((u) => u.includes("scope=settlement"))).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(searches.length);
  });

  it("always asks what happens to the days before removing a place", async () => {
    await seedTrip();
    mount();
    await menuItem("Porto", "Remove");
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await summary()).toEqual([["Lisbon", 2, 2], ["Porto", 2, 2]]);
    await menuItem("Porto", "Remove");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep days" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 2, 2]]));
    expect((await readDays(db, T)).map((d) => d.id)).toEqual(["d1", "d2", "d3", "d4"]);
  });

  it("can delete the days with the place and then focuses the previous place's menu", async () => {
    await seedTrip();
    mount();
    await menuItem("Porto", "Remove");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete days too" }));
    await vi.waitFor(async () => expect((await readDays(db, T)).map((d) => d.id)).toEqual(["d1", "d2"]));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "More actions for Lisbon" })).toHaveFocus());
  });

  it("focuses the next place's menu after removing a place", async () => {
    await seedTrip();
    mount();
    await menuItem("Lisbon", "Remove");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep days" }));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "More actions for Porto" })).toHaveFocus());
  });

  it("focuses the search when the only place is removed", async () => {
    await seedTrip();
    mount();
    await menuItem("Lisbon", "Remove");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep days" }));
    await vi.waitFor(() => expect(screen.queryByText("Lisbon")).not.toBeInTheDocument());
    await menuItem("Porto", "Remove");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep days" }));
    await vi.waitFor(() => expect(screen.getByRole("searchbox", { name: "Search a place to stay" })).toHaveFocus());
  });

  it("keeps the focus on the trigger when the removal is cancelled", async () => {
    await seedTrip();
    mount();
    await menuItem("Porto", "Remove");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    const trigger = screen.getByRole("button", { name: "More actions for Porto" });
    await vi.waitFor(() => expect(trigger).toHaveFocus());
  });

  it("still moves focus when the confirm comes after a long wait", async () => {
    await seedTrip();
    mount();
    await screen.findByText("Lisbon");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(screen.getByRole("button", { name: "More actions for Lisbon" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
      const dialog = screen.getByRole("alertdialog");
      vi.advanceTimersByTime(60_000);
      fireEvent.click(within(dialog).getByRole("button", { name: "Keep days" }));
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "More actions for Porto" })).toHaveFocus());
  });

  it("does not take focus that the user put elsewhere meanwhile", async () => {
    await seedTrip();
    mount();
    await menuItem("Lisbon", "Remove");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep days" }));
    screen.getByRole("searchbox", { name: "Search a place to stay" }).focus();
    await vi.waitFor(() => expect(screen.queryByText("Lisbon")).not.toBeInTheDocument());
    expect(screen.getByRole("searchbox", { name: "Search a place to stay" })).toHaveFocus();
  });

  it("focuses the search under the empty text on a trip without places", async () => {
    await seedTrip("owner", { planned: false });
    mount();
    const empty = await screen.findByText("No places yet. Search a city or area below.");
    const search = screen.getByRole("searchbox", { name: "Search a place to stay" });
    await vi.waitFor(() => expect(search).toHaveFocus());
    expect(empty.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("0 of 3 nights placed · 3 without a place")).toBeInTheDocument();
  });

  it("moves focus to More nights when Fewer nights disables itself", async () => {
    await seedTrip();
    mount();
    const fewer = await screen.findByRole("button", { name: "Fewer nights in Porto" });
    fewer.focus();
    await userEvent.click(fewer);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "More nights in Porto" })).toHaveFocus());
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Fewer nights in Porto" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "More nights in Porto" })).toHaveFocus();
  });

  it("moves focus to More nights when the confirmed removal lands on one night", async () => {
    await seedTrip();
    mount();
    const fewer = await screen.findByRole("button", { name: "Fewer nights in Lisbon" });
    fewer.focus();
    await userEvent.click(fewer);
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 1, 1], ["Porto", 2, 2]]));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "More nights in Lisbon" })).toHaveFocus());
    expect(screen.getByRole("button", { name: "Fewer nights in Lisbon" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "More nights in Lisbon" })).toHaveFocus();
  });

  it("keeps focus on Fewer nights when the write fails", async () => {
    await seedTrip();
    mount();
    const fewer = await screen.findByRole("button", { name: "Fewer nights in Porto" });
    vi.spyOn(db, "transaction").mockRejectedValue(new Error("write failed"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    fewer.focus();
    await userEvent.click(fewer);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(fewer).toHaveFocus();
    expect(fewer).toBeEnabled();
  });

  it("gives the nights count no label of its own, only the group names it", async () => {
    await seedTrip();
    mount();
    const lisbon = await row("Lisbon");
    const count = within(lisbon).getByRole("group", { name: "Nights in Lisbon" }).querySelector(".quick-setup__count");
    expect(count).not.toBeNull();
    expect(count).not.toHaveAttribute("aria-label");
    expect(count).toHaveTextContent("2");
  });

  it("moves a place up and down", async () => {
    await seedTrip();
    mount();
    await menuItem("Porto", "Move up");
    await vi.waitFor(async () => expect((await readStays(db, T)).map((s) => s.place.name)).toEqual(["Porto", "Lisbon"]));
    await userEvent.click(await screen.findByRole("button", { name: "More actions for Porto" }));
    expect(screen.queryByRole("menuitem", { name: "Move up" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Move down" })).toBeInTheDocument();
  });

  it("keeps the stops and lodgings of existing days when nights change", async () => {
    await seedTrip();
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Fewer nights in Porto" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]));
    await userEvent.click(screen.getByRole("button", { name: "More nights in Lisbon" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 3, 3], ["Porto", 1, 1]]));
    const days = await readDays(db, T);
    expect(days.find((d) => d.id === "d2")?.stops.map((s) => s.id)).toEqual(["s2"]);
    expect(days.filter((d) => d.lodging_id === "L").map((d) => d.id)).toEqual(["d1", "d2"]);
    expect((await db.lodgings.get("L"))?.deleted_at ?? null).toBeNull();
  });

  it("confirms before a lower night count removes a day with stops", async () => {
    await seedTrip();
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Fewer nights in Lisbon" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Deleting the day also removes 1 stop.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await summary()).toEqual([["Lisbon", 2, 2], ["Porto", 2, 2]]);
  });

  it("keeps the day without a stay when chosen, also offline, and hands focus to More nights", async () => {
    await seedTrip();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Fewer nights in Lisbon" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep the day without a stay" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 1, 1], ["Porto", 2, 2]]));
    const days = await readDays(db, T);
    expect(days.map((d) => [d.id, d.stay_id])).toEqual([["d1", "A"], ["d2", null], ["d3", "B"], ["d4", "B"]]);
    expect(days[1].stops.map((s) => s.id)).toEqual(["s2"]);
    expect((await db.trips.get(T))?.end_date).toBe("2026-12-04");
    expect(await screen.findByText("2 of 3 nights placed · 1 without a place")).toBeInTheDocument();
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "More nights in Lisbon" })).toHaveFocus());
  });

  it("asks before removing a day that only has a journal note, and Cancel changes nothing", async () => {
    await seedTrip();
    await db.journal_entries.put(journalRow("j1", "d4"));
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Fewer nights in Porto" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Deleting the day also removes 1 journal note.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await summary()).toEqual([["Lisbon", 2, 2], ["Porto", 2, 2]]);
    expect(await queued()).toEqual([]);
  });

  it("asks before removing a day that only has photos, then removes it on confirm", async () => {
    await seedTrip();
    mount(vi.fn(), vi.fn(), { d4: 2 });
    await userEvent.click(await screen.findByRole("button", { name: "Fewer nights in Porto" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Deleting the day also removes 2 photos.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]));
  });

  it("removes a really empty day at once", async () => {
    await seedTrip();
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Fewer nights in Porto" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("shows the checking stay as busy, blocks its plus and leaves other places usable", async () => {
    await seedTrip();
    mount();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/days/d4/photos")) await gate;
      return mediaResponse(url) ?? Response.json({}, { status: 404 });
    }));
    const button = (name: string) => screen.getByRole("button", { name });
    await userEvent.click(await screen.findByRole("button", { name: "Fewer nights in Porto" }));
    await vi.waitFor(() => expect(button("Fewer nights in Porto")).toHaveAttribute("aria-busy", "true"));
    expect(button("Fewer nights in Porto")).toBeEnabled();
    expect(button("Fewer nights in Porto")).toHaveFocus();
    expect(button("More nights in Porto")).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(button("More nights in Porto"));
    expect(button("More nights in Lisbon")).not.toHaveAttribute("aria-disabled");
    await userEvent.click(button("More nights in Lisbon"));
    await vi.waitFor(async () => expect((await summary())[0]).toEqual(["Lisbon", 3, 3]));
    release();
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 3, 3], ["Porto", 1, 1]]));
    expect(button("Fewer nights in Porto")).not.toHaveAttribute("aria-busy");
  });

  it("works offline: nights, order and removal are written locally, search is disabled", async () => {
    await seedTrip();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { fetchMock } = mount();
    expect(await screen.findByRole("searchbox", { name: "Search a place to stay" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "More nights in Porto" }));
    await vi.waitFor(async () => expect(await summary()).toEqual([["Lisbon", 2, 2], ["Porto", 3, 3]]));
    await menuItem("Porto", "Move up");
    await vi.waitFor(async () => expect((await readStays(db, T)).map((s) => s.place.name)).toEqual(["Porto", "Lisbon"]));
    expect(await queued()).toContainEqual(["stays", "B"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("has no lodging, stop, transport or budget controls", async () => {
    await seedTrip();
    mount();
    await row("Lisbon");
    const names = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent ?? "");
    expect(names.filter((n) => /lodging|hotel|stop|transport|budget|booking|flight/i.test(n))).toEqual([]);
    expect(screen.queryByText("Hotel Sol")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "More actions for Lisbon" }));
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Move down", "Remove"]);
  });

  it("renders nothing for a viewer", async () => {
    await seedTrip("viewer");
    mount();
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText("Quick setup")).not.toBeInTheDocument();
  });

  it("Done calls onDone then onClose", async () => {
    await seedTrip();
    const { onDone, onClose } = mount();
    await userEvent.click(await screen.findByRole("button", { name: "Done" }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
