import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppRouter } from "../../app/router";

afterEach(() => vi.unstubAllGlobals());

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

function stubApi(initial: object[] = [], createStatus = 201) {
  const trips = [...initial];
  const posts: Record<string, unknown>[] = [];
  const fn = vi.fn((url: string, init?: RequestInit) => {
    if (url === "/api/auth/me")
      return Promise.resolve(
        Response.json({ id: "u1", email: "a@b.c", display_name: null }),
      );
    if (url === "/api/trips" && init?.method === "POST") {
      const body = JSON.parse(init.body as string);
      posts.push(body);
      if (createStatus !== 201) {
        return Promise.resolve(
          Response.json(
            { code: "validation_error", message: "Bad trip" },
            { status: createStatus },
          ),
        );
      }
      const created = {
        ...baseTrip,
        daily_budget_minor: null,
        daily_budget_currency: null,
        vehicle_profile: null,
        ...body,
      };
      trips.push(created);
      return Promise.resolve(Response.json(created, { status: 201 }));
    }
    if (url === "/api/trips") return Promise.resolve(Response.json(trips));
    const match = /^\/api\/trips\/(.+)$/.exec(url);
    const found =
      match && trips.find((t) => (t as { id: string }).id === match[1]);
    if (found) return Promise.resolve(Response.json(found));
    return Promise.reject(new Error(`unexpected ${url}`));
  });
  vi.stubGlobal("fetch", fn);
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
    stubApi([]);
    renderAt();
    expect(await screen.findByText("No trips yet")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "New trip" }),
    ).toBeInTheDocument();
  });

  it("lists trips as cards with dates, style and budget", async () => {
    stubApi([baseTrip]);
    renderAt();
    const card = await screen.findByRole("link", { name: /Algarve loop/ });
    expect(card).toHaveAttribute("href", `/trips/${baseTrip.id}`);
    expect(within(card).getByText("Road trip")).toBeInTheDocument();
    expect(within(card).getByText(/May 1.*May 8, 2027/)).toBeInTheDocument();
    expect(within(card).getByText(/60/)).toBeInTheDocument();
  });

  it("keeps Settings and Sign out reachable", async () => {
    stubApi([baseTrip]);
    renderAt();
    expect(
      await screen.findByRole("link", { name: "Settings" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Sign out" }),
    ).toBeInTheDocument();
  });

  it("shows an error notice when the list cannot be loaded", async () => {
    const fn = vi.fn((url: string) =>
      url === "/api/auth/me"
        ? Promise.resolve(
            Response.json({ id: "u1", email: "a@b.c", display_name: null }),
          )
        : Promise.resolve(
            Response.json({ code: "boom", message: "x" }, { status: 500 }),
          ),
    );
    vi.stubGlobal("fetch", fn);
    renderAt();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /could not load your trips/i,
    );
  });
});

describe("create trip", () => {
  it("creates a trip, shows it in the list, and opens it", async () => {
    const { posts } = stubApi([]);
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
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      title: "Lofoten",
      start_date: "2027-06-01",
      end_date: "2027-06-07",
      travel_style: "road_trip",
      vehicle_profile: "camper",
      daily_budget_minor: 4550,
      daily_budget_currency: "EUR",
    });
    expect(posts[0].id).toMatch(/^[0-9a-f-]{36}$/);

    await user.click(card);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Lofoten" }),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(
      `/trips/${posts[0].id as string}`,
    );
  });

  it("requires a title and sends nothing when empty", async () => {
    const { posts } = stubApi([]);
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
    expect(posts).toHaveLength(0);
  });

  it("rejects an end date before the start date", async () => {
    const { posts } = stubApi([]);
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
    expect(posts).toHaveLength(0);
  });

  it("keeps the sheet open and shows an error when the server rejects", async () => {
    stubApi([], 422);
    const user = userEvent.setup();
    renderAt();
    await user.click(await screen.findByRole("button", { name: "New trip" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Title"), "X");
    await user.click(
      within(dialog).getByRole("button", { name: "Create trip" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      /could not create/i,
    );
  });

  it("closes on Cancel and Escape", async () => {
    stubApi([]);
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
