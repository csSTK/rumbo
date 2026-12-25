import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppRouter } from "../../app/router";
import { localIsoDate } from "../home/nextUp";
import { db } from "../../shared/offline/db";
import { syncEngine } from "../../shared/offline/instance";
import { LAZY_CHUNK_TIMEOUT } from "../../test/waits";
import { STACKED_HEADER_QUERY } from "../../shared/styles/layout";

vi.mock("maplibre-gl", async () => (await import("../../test/maplibre-mock")).maplibreMock);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const baseTrip = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Algarve loop",
  start_date: "2027-05-01",
  end_date: "2027-05-08",
  travel_style: "road_trip",
  vehicle_profile: "camper",
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: 6000,
  daily_budget_currency: "EUR",
  cover_image_url: null,
  version: 1,
  created_at: "2026-11-09T10:00:00Z",
  updated_at: "2026-11-09T10:00:00Z",
  role: "owner",
};

async function stubApi(initial: object[] = []) {
  await db.clearAll();
  await db.setMeta("cursor", "c0");
  for (const t of initial) {
    await db.trips.put({ deleted_at: null, ...(t as { id: string; version: number }) });
    await db.memberships.put({
      trip_id: (t as { id: string }).id,
      role: (t as { role: "owner" | "editor" | "viewer" }).role,
    });
  }
  const fn = vi.fn((url: string) => {
    if (url === "/api/auth/me")
      return Promise.resolve(
        Response.json({ id: "u1", email: "a@b.c", display_name: null }),
      );
    return Promise.resolve(
      Response.json({ code: "nf", message: url }, { status: 404 }),
    );
  });
  vi.stubGlobal("fetch", fn);
  /** Trips waiting to be sent (creates). */
  const posts = async () =>
    (await db.outbox.toArray())
      .filter((e) => e.table === "trips")
      .map((e) => ({ id: e.id, ...e.data }));
  return { fn, posts };
}

function renderAt(path = "/") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createAppRouter(
    client,
    createMemoryHistory({ initialEntries: [path] }),
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe("trip list", () => {
  it("shows an empty state with a create action when there are no trips", async () => {
    await stubApi([]);
    renderAt();
    expect(await screen.findByText("No trips yet")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Plan a new trip" }),
    ).toBeInTheDocument();
  });

  it("lists trips as cards with dates, style and budget", async () => {
    await stubApi([baseTrip]);
    renderAt();
    const card = await screen.findByRole("link", { name: /Algarve loop/ });
    expect(card).toHaveAttribute("href", `/trips/${baseTrip.id}`);
    expect(within(card).getByText("Road trip")).toBeInTheDocument();
    expect(within(card).getByText(/May 1.*May 8, 2027/)).toBeInTheDocument();
    expect(within(card).getByText("€60.00 / day")).toBeInTheDocument();
  });

  it("labels a city trip card 'City trip'", async () => {
    await stubApi([{ ...baseTrip, travel_style: "city_trip", vehicle_profile: null }]);
    renderAt();
    const card = await screen.findByRole("link", { name: /Algarve loop/ });
    expect(within(card).getByText("City trip")).toBeInTheDocument();
  });

  it("keeps Settings and Sign out reachable", async () => {
    await stubApi([baseTrip]);
    renderAt();
    expect(
      await screen.findByRole("link", { name: "Settings" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Sign out" }),
    ).toBeInTheDocument();
  });

  it("stacks the home header where the stacked-header query matches", async () => {
    await stubApi([baseTrip]);
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: q === STACKED_HEADER_QUERY,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    renderAt();
    await screen.findByRole("link", { name: "Settings" });
    expect(document.querySelector(".trips")).toHaveAttribute("data-header", "stacked");
  });

  it("keeps the home header on one row otherwise", async () => {
    await stubApi([baseTrip]);
    renderAt();
    await screen.findByRole("link", { name: "Settings" });
    expect(document.querySelector(".trips")).not.toHaveAttribute("data-header");
  });

  it("shows trips from this device while offline and hides deleted ones", async () => {
    await stubApi([baseTrip, { ...baseTrip, id: "gone", title: "Old", deleted_at: "2026-11-09T11:00:00Z", role: "owner" }]);
    await db.trips.update("gone", { deleted_at: "2026-11-09T11:00:00Z" });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    renderAt();
    expect(await screen.findByRole("link", { name: /Algarve loop/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Old/ })).not.toBeInTheDocument();
  });

  it("does not claim there are no trips before the first sync", async () => {
    await stubApi([]);
    await db.meta.clear();
    renderAt();
    await screen.findByRole("button", { name: "Plan a new trip" });
    expect(screen.queryByText("No trips yet")).not.toBeInTheDocument();
  });
});

function isoOffset(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return localIsoDate(d);
}

describe("start screen", () => {
  it("shows the nearest upcoming trip as Next up with countdown and stop count, the rest under Later", async () => {
    await stubApi([
      { ...baseTrip, id: "t-far", title: "Far trip", start_date: isoOffset(60), end_date: isoOffset(65) },
      { ...baseTrip, id: "t-near", title: "Near trip", start_date: isoOffset(5), end_date: isoOffset(9) },
      { ...baseTrip, id: "t-undated", title: "Someday", start_date: null, end_date: null },
    ]);
    await db.days.put({ id: "d1", trip_id: "t-near", position: 1, title: null, version: 1, deleted_at: null } as never);
    await db.places.put({ id: "p1", name: "A", longitude: 1, latitude: 1, country_code: "PT", version: 1, deleted_at: null } as never);
    await db.stops.put({ id: "s1", day_id: "d1", position: 0, place_id: "p1", kind: "sight", version: 1, deleted_at: null } as never);
    renderAt();
    const next = await screen.findByRole("region", { name: "Next up" });
    expect(within(next).getByText("Near trip")).toBeInTheDocument();
    expect(within(next).getByText("5 days to go")).toBeInTheDocument();
    expect(within(next).getByText("Road trip")).toBeInTheDocument();
    expect(await within(next).findByText("1 stop")).toBeInTheDocument();
    const later = screen.getByRole("region", { name: "Later" });
    expect(within(later).getByText("Far trip")).toBeInTheDocument();
    expect(within(later).getByText("Someday")).toBeInTheDocument();
    expect(within(later).queryByText("Near trip")).not.toBeInTheDocument();
  });

  it("says On the road for an ongoing trip", async () => {
    await stubApi([{ ...baseTrip, start_date: isoOffset(-2), end_date: isoOffset(3) }]);
    renderAt();
    const next = await screen.findByRole("region", { name: "Next up" });
    expect(within(next).getByText("On the road")).toBeInTheDocument();
  });

  it("opens past trips from a Past trips entry, not in Next up or Later", async () => {
    await stubApi([{ ...baseTrip, id: "t-old", title: "Old trip", start_date: isoOffset(-20), end_date: isoOffset(-15) }]);
    const user = userEvent.setup();
    renderAt();
    const entry = await screen.findByRole("button", { name: /Past trips/ });
    expect(screen.queryByRole("region", { name: "Next up" })).not.toBeInTheDocument();
    expect(screen.queryByText("Old trip")).not.toBeInTheDocument();
    await user.click(entry);
    expect(await screen.findByRole("link", { name: /Old trip/ })).toBeInTheDocument();
  });

  it("greets the signed-in user by name", async () => {
    await stubApi([]);
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      Promise.resolve(
        url === "/api/auth/me"
          ? Response.json({ id: "u1", email: "a@b.c", display_name: "Ana" })
          : Response.json({ code: "nf", message: url }, { status: 404 }),
      ),
    );
    renderAt();
    expect(await screen.findByText("Hello, Ana")).toBeInTheDocument();
  });
});

describe("create trip", () => {
  it("opens the Where to? sheet, creates a trip and opens it", async () => {
    const { posts } = await stubApi([]);
    const user = userEvent.setup();
    const router = renderAt();
    await user.click(await screen.findByRole("button", { name: "Plan a new trip" }));

    const dialog = await screen.findByRole("dialog", { name: "Where to?" });
    await user.type(within(dialog).getByLabelText("From"), "2027-06-01");
    await user.type(within(dialog).getByLabelText("To"), "2027-06-07");
    await user.click(within(dialog).getByRole("button", { name: "Create trip" }));

    const sent = await posts();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: "New trip",
      start_date: "2027-06-01",
      end_date: "2027-06-07",
      travel_style: "road_trip",
    });
    expect(sent[0].id).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/trips/${sent[0].id}`));
    expect(
      await screen.findByRole(
        "heading",
        { level: 1, name: "New trip" },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
  });

  it("closes on Cancel and Escape", async () => {
    await stubApi([]);
    const user = userEvent.setup();
    renderAt();
    await user.click(await screen.findByRole("button", { name: "Plan a new trip" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "Plan a new trip" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });
});

describe("create trip opens Quick setup", () => {
  it.each([
    ["Road trip", "road_trip"],
    ["Backpacking", "backpacking"],
    ["City trip", "city_trip"],
  ])("opens it after creating a %s", async (label, style) => {
    const { posts } = await stubApi([]);
    const user = userEvent.setup();
    const router = renderAt();
    await user.click(await screen.findByRole("button", { name: "Plan a new trip" }));
    const dialog = await screen.findByRole("dialog", { name: "Where to?" });
    await user.click(within(dialog).getByRole("radio", { name: label }));
    await user.click(within(dialog).getByRole("button", { name: "Create trip" }));
    const sent = await posts();
    expect(sent[0]).toMatchObject({ travel_style: style });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/trips/${sent[0].id}`));
    expect(await screen.findByRole("dialog", { name: "Quick setup" }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument();
    // The request is taken over once; the address no longer carries it.
    await waitFor(() => expect(router.state.location.search).toEqual({ overview: true }));
  });
  it("opens the import sheet instead of Quick setup after Import a plan", async () => {
    const { posts } = await stubApi([]);
    vi.spyOn(syncEngine, "syncNow").mockResolvedValue("ok");
    const user = userEvent.setup();
    const router = renderAt();
    await user.click(await screen.findByRole("button", { name: "Plan a new trip" }));
    const dialog = await screen.findByRole("dialog", { name: "Where to?" });
    await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
    const sent = await posts();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/trips/${sent[0].id}`));
    expect(await screen.findByRole("region", { name: "Import a plan" }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Quick setup" })).not.toBeInTheDocument();
    await waitFor(() => expect(router.state.location.search).toEqual({ overview: true }));
  });
});
