import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppRouter } from "../../app/router";
import { db } from "../../shared/offline/db";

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
      screen.getByRole("button", { name: "New trip" }),
    ).toBeInTheDocument();
  });

  it("lists trips as cards with dates, style and budget", async () => {
    await stubApi([baseTrip]);
    renderAt();
    const card = await screen.findByRole("link", { name: /Algarve loop/ });
    expect(card).toHaveAttribute("href", `/trips/${baseTrip.id}`);
    expect(within(card).getByText("Road trip")).toBeInTheDocument();
    expect(within(card).getByText(/May 1.*May 8, 2027/)).toBeInTheDocument();
    expect(within(card).getByText(/60/)).toBeInTheDocument();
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
    await screen.findByRole("button", { name: "New trip" });
    expect(screen.queryByText("No trips yet")).not.toBeInTheDocument();
  });
});

describe("create trip", () => {
  it("creates a trip, shows it in the list, and opens it", async () => {
    const { posts } = await stubApi([]);
    const user = userEvent.setup();
    const router = renderAt();
    await user.click(await screen.findByRole("button", { name: "New trip" }));

    const dialog = await screen.findByRole("dialog", { name: "New trip" });
    await user.type(within(dialog).getByLabelText("Title"), "  Lofoten  ");
    await user.type(within(dialog).getByLabelText("Start date"), "2027-06-01");
    await user.type(within(dialog).getByLabelText("End date"), "2027-06-07");
    await user.click(within(dialog).getByRole("radio", { name: "Road trip" }));
    await user.selectOptions(
      within(dialog).getByLabelText("Vehicle"),
      "camper",
    );
    await user.type(within(dialog).getByLabelText("Daily budget"), "45.50");
    await user.click(
      within(dialog).getByRole("button", { name: "Create trip" }),
    );

    const card = await screen.findByRole("link", { name: /Lofoten/ });
    // The card comes from the live query as soon as the local write lands; the sheet closes when
    // the write promise resolves a tick later, so wait for it instead of asserting synchronously.
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    const sent = await posts();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: "Lofoten",
      start_date: "2027-06-01",
      end_date: "2027-06-07",
      travel_style: "road_trip",
      vehicle_profile: "camper",
      daily_budget_minor: 4550,
      daily_budget_currency: "EUR",
    });
    expect(sent[0].id).toMatch(/^[0-9a-f-]{36}$/);

    await user.click(card);
    // The trip page and map are lazy chunks; loading them can exceed the 1s default under load.
    expect(
      await screen.findByRole(
        "heading",
        { level: 1, name: "Lofoten" },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(
      `/trips/${sent[0].id}`,
    );
  });

  it("creates a city trip without a vehicle", async () => {
    const { posts } = await stubApi([]);
    const user = userEvent.setup();
    renderAt();
    await user.click(await screen.findByRole("button", { name: "New trip" }));
    const dialog = await screen.findByRole("dialog", { name: "New trip" });
    await user.type(within(dialog).getByLabelText("Title"), "Lisbon weekend");
    await user.click(within(dialog).getByRole("radio", { name: "Road trip" }));
    await user.selectOptions(within(dialog).getByLabelText("Vehicle"), "camper");
    await user.click(within(dialog).getByRole("radio", { name: "City trip" }));
    expect(within(dialog).queryByLabelText("Vehicle")).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Create trip" }));
    const sent = await posts();
    expect(sent[0]).toMatchObject({
      travel_style: "city_trip",
      vehicle_profile: null,
    });
  });

  it("stores a JPY budget without decimals", async () => {
    const { posts } = await stubApi([]);
    const user = userEvent.setup();
    renderAt();
    await user.click(await screen.findByRole("button", { name: "New trip" }));
    const dialog = await screen.findByRole("dialog", { name: "New trip" });
    await user.type(within(dialog).getByLabelText("Title"), "Kyoto");
    await user.type(within(dialog).getByLabelText("Daily budget"), "5000");
    await user.clear(within(dialog).getByLabelText("Currency"));
    await user.type(within(dialog).getByLabelText("Currency"), "jpy");
    await user.click(within(dialog).getByRole("button", { name: "Create trip" }));
    const sent = await posts();
    expect(sent[0]).toMatchObject({
      daily_budget_minor: 5000,
      daily_budget_currency: "JPY",
    });
  });

  it("requires a title and sends nothing when empty", async () => {
    const { posts } = await stubApi([]);
    const user = userEvent.setup();
    renderAt();
    await user.click(await screen.findByRole("button", { name: "New trip" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(
      within(dialog).getByRole("button", { name: "Create trip" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      /title/i,
    );
    expect(await posts()).toHaveLength(0);
  });

  it("rejects an end date before the start date", async () => {
    const { posts } = await stubApi([]);
    const user = userEvent.setup();
    renderAt();
    await user.click(await screen.findByRole("button", { name: "New trip" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Title"), "X");
    await user.type(within(dialog).getByLabelText("Start date"), "2027-06-07");
    await user.type(within(dialog).getByLabelText("End date"), "2027-06-01");
    await user.click(
      within(dialog).getByRole("button", { name: "Create trip" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      /end date/i,
    );
    expect(await posts()).toHaveLength(0);
  });

  it("closes on Cancel and Escape", async () => {
    await stubApi([]);
    const user = userEvent.setup();
    renderAt();
    await user.click(await screen.findByRole("button", { name: "New trip" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "New trip" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });
});
