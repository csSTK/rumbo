import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppRouter } from "../../app/router";
import { db } from "../../shared/offline/db";

vi.mock("maplibre-gl", async () => (await import("../../test/maplibre-mock")).maplibreMock);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function stubApi() {
  const TEMPLATE = { id: "tpl-1", title: "Portugal coast", travel_style: "road_trip", description: null, day_count: 10, stay_names: ["Lisboa"], preview_points: [[-9.1, 38.7]], created_at: "2026-11-01T10:00:00Z", updated_at: "2026-11-01T10:00:00Z" };
  await db.clearAll();
  await db.setMeta("cursor", "c0");
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve(
        url === "/api/templates"
          ? Response.json([TEMPLATE])
          : url === "/api/templates/tpl-1/trips"
            ? Response.json({ id: "new-trip", title: "x" }, { status: 201 })
            : url === "/api/auth/me"
          ? Response.json({ id: "u1", email: "a@b.c", display_name: null })
          : Response.json({ code: "nf", message: url }, { status: 404 }),
      ),
    ),
  );
}

/** History [/settings, <path>] so a stray extra or missing entry shows in the index. */
function renderAt(path = "/") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const history = createMemoryHistory({ initialEntries: ["/settings", path], initialIndex: 1 });
  const router = createAppRouter(client, history);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, history };
}

const idx = (r: { state: { location: { state: unknown } } }) => (r.state.location.state as { __TSR_index: number }).__TSR_index;
const plan = () => screen.findByRole("button", { name: "Plan a new trip" });
const sheetGone = () => waitFor(() => expect(screen.queryByRole("dialog", { name: "Where to?" })).not.toBeInTheDocument());

describe("new-trip sheet and history", () => {
  it("opening adds exactly one history entry and Back closes the sheet on the start screen", async () => {
    await stubApi();
    const user = userEvent.setup();
    const { router, history } = renderAt();
    await user.click(await plan());
    await screen.findByRole("dialog", { name: "Where to?" });
    expect(idx(router)).toBe(2);
    expect(router.state.location.search).toEqual({ new: true });
    act(() => history.back());
    await sheetGone();
    expect(router.state.location.pathname).toBe("/");
    expect(idx(router)).toBe(1);
  });

  it.each([
    ["Cancel", async (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("button", { name: "Cancel" }))],
    ["Escape", async (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Escape}")],
  ])("%s closes without leaving an extra entry", async (_n, close) => {
    await stubApi();
    const user = userEvent.setup();
    const { router } = renderAt();
    await user.click(await plan());
    await screen.findByRole("dialog", { name: "Where to?" });
    await close(user);
    await sheetGone();
    expect(idx(router)).toBe(1);
    expect(router.state.location.search).toEqual({});
  });

  it("opens from a shared link or reload with the param and closes by replacing, not stacking", async () => {
    await stubApi();
    const user = userEvent.setup();
    const { router } = renderAt("/?new=true");
    await screen.findByRole("dialog", { name: "Where to?" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await sheetGone();
    expect(idx(router)).toBe(1);
    expect(router.state.location.search).toEqual({});
  });

  it("a created trip replaces the sheet entry, so Back does not reopen the sheet", async () => {
    await stubApi();
    const user = userEvent.setup();
    const { router, history } = renderAt();
    await user.click(await plan());
    const dialog = await screen.findByRole("dialog", { name: "Where to?" });
    await user.click(within(dialog).getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/trips\//));
    expect(idx(router)).toBe(2);
    act(() => history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(router.state.location.search).toEqual({});
    expect(screen.queryByRole("dialog", { name: "Where to?" })).not.toBeInTheDocument();
  });

  it("creating from a template replaces the sheet entry like a direct create, without a Back", async () => {
    await stubApi();
    const user = userEvent.setup();
    const { router } = renderAt();
    await user.click(await plan());
    await user.click(await screen.findByRole("button", { name: "Start from a template" }));
    const picker = await screen.findByRole("dialog", { name: "Start from a template" });
    await user.click(within(picker).getByRole("button", { name: /Portugal coast/ }));
    const sheet = await screen.findByRole("dialog", { name: "Start a trip from this template" });
    await user.click(within(sheet).getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/trips/new-trip"));
    await new Promise((r) => setTimeout(r, 50));
    expect(router.state.location.pathname).toBe("/trips/new-trip");
    expect(idx(router)).toBe(2);
    act(() => router.history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(router.state.location.search).toEqual({});
    expect(idx(router)).toBe(1);
  });
});
