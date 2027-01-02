import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppRouter } from "../../../app/router";
import { db } from "../../../shared/offline/db";
import { syncEngine } from "../../../shared/offline/instance";
import { visitedQueryKey } from "../../visited/useVisited";

vi.mock('../../map/LazyTripMap', () => ({ default: () => null }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TRIP_ID = "11111111-1111-4111-8111-111111111111";
const ME = { id: "u1", email: "ada@example.com", display_name: null };

type Role = "owner" | "editor" | "viewer";

const trip = (role: Role) => ({
  id: TRIP_ID,
  title: "Lofoten",
  start_date: null,
  end_date: null,
  travel_style: "road_trip",
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: "2026-11-09T10:00:00Z",
  updated_at: "2026-11-09T10:00:00Z",
  role,
});

const members = (myRole: Role) => [
  {
    user_id: "u1",
    email: "ada@example.com",
    display_name: "Ada",
    role: myRole,
  },
  {
    user_id: "u2",
    email: "bob@example.com",
    display_name: "Bob",
    role: myRole === "owner" ? "editor" : "owner",
  },
];

interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

async function stubApi(
  myRole: Role,
  overrides: Record<string, () => Response> = {},
) {
  await db.clearAll();
  await db.setMeta("cursor", "c0");
  const { role: _role, ...tripRow } = trip(myRole);
  await db.trips.put({ ...tripRow, deleted_at: null });
  await db.memberships.put({ trip_id: TRIP_ID, role: myRole });
  const calls: Call[] = [];
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const key = `${method} ${url}`;
    if (method !== "GET")
      calls.push({
        method,
        url,
        body: init?.body ? JSON.parse(init.body as string) : undefined,
      });
    if (overrides[key]) return Promise.resolve(overrides[key]());
    if (key === "GET /api/auth/me") return Promise.resolve(Response.json(ME));
    if (key === `GET /api/trips/${TRIP_ID}/members`)
      return Promise.resolve(Response.json(members(myRole)));
    if (key === `GET /api/trips/${TRIP_ID}/members/me`)
      return Promise.resolve(Response.json({ role: myRole, count_in_visited: true }));
    if (key === `PATCH /api/trips/${TRIP_ID}/members/me`)
      return Promise.resolve(Response.json({ role: myRole, count_in_visited: false }));
    if (key === `POST /api/trips/${TRIP_ID}/members`)
      return Promise.resolve(
        Response.json(
          {
            id: "i1",
            email: "cy@example.com",
            role: "viewer",
            status: "pending",
            created_at: "2026-11-10T10:00:00Z",
          },
          { status: 201 },
        ),
      );
    if (key === `GET /api/trips/${TRIP_ID}/invites`)
      return Promise.resolve(
        Response.json([
          {
            id: "i9",
            email: "dee@example.com",
            role: "editor",
            status: "pending",
            created_at: "2026-11-10T10:00:00Z",
          },
        ]),
      );
    if (key === `GET /api/trips/${TRIP_ID}/invite-links`)
      return Promise.resolve(Response.json([]));
    if (method === "PATCH" || method === "DELETE")
      return Promise.resolve(
        method === "DELETE"
          ? new Response(null, { status: 204 })
          : Response.json(members(myRole)[1]),
      );
    return Promise.reject(new Error(`unexpected ${key}`));
  });
  vi.stubGlobal("fetch", fn);
  return { calls };
}

async function confirmDialog(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
) {
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: label }));
}

let lastClient: QueryClient;

function renderMembers() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  lastClient = client;
  const router = createAppRouter(
    client,
    createMemoryHistory({ initialEntries: [`/trips/${TRIP_ID}/members`] }),
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

const err = (status: number, code: string, message: string) => () =>
  Response.json({ code, message }, { status });

describe("members screen as owner", () => {
  it("lists members with their roles", async () => {
    await stubApi("owner");
    renderMembers();
    const bob = await screen.findByRole("listitem", { name: /Bob/ });
    expect(within(bob).getByText("bob@example.com")).toBeInTheDocument();
    expect(within(bob).getByLabelText("Role for Bob")).toHaveValue("editor");
  });

  it("marks my own row with You and nobody else's", async () => {
    await stubApi("owner");
    renderMembers();
    const ada = await screen.findByRole("listitem", { name: /Ada/ });
    expect(within(ada).getByText("You")).toBeInTheDocument();
    expect(within(await screen.findByRole("listitem", { name: /Bob/ })).queryByText("You")).toBeNull();
  });

  it("invites by email with a role", async () => {
    const { calls } = await stubApi("owner");
    const user = userEvent.setup();
    renderMembers();
    await user.type(await screen.findByLabelText("Email"), "Cy@Example.com");
    await user.selectOptions(screen.getByLabelText("Invite role"), "viewer");
    await user.click(screen.getByRole("button", { name: "Invite" }));
    await screen.findByText(/invited cy@example.com/i);
    expect(calls).toContainEqual({
      method: "POST",
      url: `/api/trips/${TRIP_ID}/members`,
      body: { email: "Cy@Example.com", role: "viewer" },
    });
  });

  it("lists pending invitations and revokes one", async () => {
    const { calls } = await stubApi("owner");
    const user = userEvent.setup();
    renderMembers();
    const pending = await screen.findByRole("listitem", {
      name: "Invitation for dee@example.com",
    });
    expect(within(pending).getByText("Editor")).toBeInTheDocument();
    await user.click(
      within(pending).getByRole("button", {
        name: "Revoke invitation for dee@example.com",
      }),
    );
    expect(calls).toContainEqual({
      method: "DELETE",
      url: `/api/trips/${TRIP_ID}/invites/i9`,
      body: undefined,
    });
  });

  it("shows a notice when the person is already a member", async () => {
    await stubApi("owner", {
      [`POST /api/trips/${TRIP_ID}/members`]: err(
        409,
        "conflict",
        "Already a member",
      ),
    });
    const user = userEvent.setup();
    renderMembers();
    await user.type(await screen.findByLabelText("Email"), "bob@example.com");
    await user.click(screen.getByRole("button", { name: "Invite" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /already a member/i,
    );
  });

  it("changes a member's role", async () => {
    const { calls } = await stubApi("owner");
    const user = userEvent.setup();
    renderMembers();
    await user.selectOptions(
      await screen.findByLabelText("Role for Bob"),
      "viewer",
    );
    expect(calls).toContainEqual({
      method: "PATCH",
      url: `/api/trips/${TRIP_ID}/members/u2`,
      body: { role: "viewer" },
    });
  });

  it("asks before making someone an owner and saves after confirming", async () => {
    const { calls } = await stubApi("owner");
    const user = userEvent.setup();
    renderMembers();
    await user.selectOptions(await screen.findByLabelText("Role for Bob"), "owner");
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Make Bob an owner?");
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
    await confirmDialog(user, "Make owner");
    expect(calls).toContainEqual({
      method: "PATCH",
      url: `/api/trips/${TRIP_ID}/members/u2`,
      body: { role: "owner" },
    });
  });

  it("keeps the old role and sends nothing when making an owner is cancelled", async () => {
    const { calls } = await stubApi("owner");
    const user = userEvent.setup();
    renderMembers();
    const select = await screen.findByLabelText("Role for Bob");
    await user.selectOptions(select, "owner");
    await confirmDialog(user, "Cancel");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(select).toHaveValue("editor");
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("asks before lowering my own role and keeps it when cancelled", async () => {
    const { calls } = await stubApi("owner");
    const user = userEvent.setup();
    renderMembers();
    const select = await screen.findByLabelText("Role for Ada");
    await user.selectOptions(select, "viewer");
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Change your role to Viewer?");
    await confirmDialog(user, "Cancel");
    expect(select).toHaveValue("owner");
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("removes a member", async () => {
    const { calls } = await stubApi("owner");
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    await confirmDialog(user, "Remove");
    expect(calls).toContainEqual({
      method: "DELETE",
      url: `/api/trips/${TRIP_ID}/members/u2`,
      body: undefined,
    });
  });

  it("sends no request when removing is cancelled", async () => {
    const { calls } = await stubApi("owner");
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    await confirmDialog(user, "Cancel");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it("hides Leave for the only owner", async () => {
    await stubApi("owner");
    renderMembers();
    await screen.findByRole("listitem", { name: /Bob/ });
    expect(
      screen.queryByRole("button", { name: "Leave trip" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("To leave, make someone else an owner first."),
    ).toBeInTheDocument();
  });

  it("lets an owner with a co-owner leave after confirming", async () => {
    const { calls } = await stubApi("owner", {
      [`GET /api/trips/${TRIP_ID}/members`]: () =>
        Response.json(members("owner").map((m) => ({ ...m, role: "owner" }))),
    });
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Leave trip" }));
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    await confirmDialog(user, "Leave trip");
    expect(calls).toContainEqual({
      method: "DELETE",
      url: `/api/trips/${TRIP_ID}/members/u1`,
      body: undefined,
    });
  });

  it("shows the last-owner error", async () => {
    await stubApi("owner", {
      [`GET /api/trips/${TRIP_ID}/members`]: () =>
        Response.json(members("owner").map((m) => ({ ...m, role: "owner" }))),
      [`DELETE /api/trips/${TRIP_ID}/members/u1`]: err(
        409,
        "conflict",
        "A trip needs at least one owner",
      ),
    });
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Leave trip" }));
    await confirmDialog(user, "Leave trip");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /at least one owner/i,
    );
  });

  it("clears an earlier error when a later action succeeds", async () => {
    await stubApi("owner", {
      [`POST /api/trips/${TRIP_ID}/members`]: err(
        409,
        "conflict",
        "Already a member",
      ),
    });
    const user = userEvent.setup();
    renderMembers();
    await user.type(await screen.findByLabelText("Email"), "bob@example.com");
    await user.click(screen.getByRole("button", { name: "Invite" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /already a member/i,
    );
    await user.selectOptions(screen.getByLabelText("Role for Bob"), "viewer");
    await vi.waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
  });
  it("points to the budget screen when removing a member with an open balance", async () => {
    await stubApi("owner", {
      [`DELETE /api/trips/${TRIP_ID}/members/u2`]: err(
        409,
        "member_has_budget_entries",
        "This member has an open balance. Settle up first.",
      ),
    });
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    await confirmDialog(user, "Remove");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/budget/i);
    expect(alert).toHaveTextContent(/this person still has an open balance/i);
    expect(within(alert).getByRole("link", { name: "budget screen" })).toBeInTheDocument();
  });
});

describe.each(["viewer", "editor"] as const)("members screen as %s", (role) => {
  it("is read-only: no invite, role pickers or remove buttons", async () => {
    await stubApi(role);
    renderMembers();
    await screen.findByRole("listitem", { name: /Bob/ });
    expect(screen.queryByLabelText("Email")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Invite" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Remove/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Owner")).toBeInTheDocument();
  });

  it("lets the member leave the trip", async () => {
    const { calls } = await stubApi(role);
    const user = userEvent.setup();
    const router = renderMembers();
    await user.click(await screen.findByRole("button", { name: "Leave trip" }));
    await confirmDialog(user, "Leave trip");
    expect(calls).toContainEqual({
      method: "DELETE",
      url: `/api/trips/${TRIP_ID}/members/u1`,
      body: undefined,
    });
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });
  it("points to the budget screen when leaving with an open balance", async () => {
    await stubApi(role, {
      [`DELETE /api/trips/${TRIP_ID}/members/u1`]: err(
        409,
        "member_has_budget_entries",
        "This member has an open balance. Settle up first.",
      ),
    });
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Leave trip" }));
    await confirmDialog(user, "Leave trip");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/you still have an open balance/i);
    expect(within(alert).getByRole("link", { name: "budget screen" })).toBeInTheDocument();
  });
});

describe("members screen syncs my own membership changes", () => {
  it("syncs after leaving so the trip is dropped locally", async () => {
    await stubApi("owner", {
      [`GET /api/trips/${TRIP_ID}/members`]: () =>
        Response.json(members("owner").map((m) => ({ ...m, role: "owner" }))),
    });
    const sync = vi.spyOn(syncEngine, "syncNow").mockImplementation(async () => {
      await db.trips.delete(TRIP_ID);
      await db.memberships.delete(TRIP_ID);
      return "ok";
    });
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Leave trip" }));
    await confirmDialog(user, "Leave trip");
    await waitFor(() => expect(sync).toHaveBeenCalled());
    await waitFor(async () => expect(await db.trips.get(TRIP_ID)).toBeUndefined());
  });

  it("syncs after lowering my own role so owner controls disappear", async () => {
    await stubApi("owner");
    const sync = vi.spyOn(syncEngine, "syncNow").mockImplementation(async () => {
      await db.memberships.put({ trip_id: TRIP_ID, role: "viewer" });
      return "ok";
    });
    const user = userEvent.setup();
    renderMembers();
    await user.selectOptions(
      await screen.findByLabelText("Role for Ada"),
      "viewer",
    );
    await confirmDialog(user, "Change role");
    await waitFor(() => expect(sync).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByLabelText("Role for Bob")).toBeNull(),
    );
  });

  it("does not sync after changing someone else's role", async () => {
    const { calls } = await stubApi("owner");
    const sync = vi.spyOn(syncEngine, "syncNow").mockResolvedValue("ok");
    const user = userEvent.setup();
    renderMembers();
    await user.selectOptions(
      await screen.findByLabelText("Role for Bob"),
      "viewer",
    );
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(sync).not.toHaveBeenCalled();
  });
});

describe("members screen errors", () => {
  it("shows an error when the trip is not on this device", async () => {
    await stubApi("owner");
    await db.trips.clear();
    renderMembers();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /could not load/i,
    );
  });
});

describe("members screen offline", () => {
  it("disables inviting and role changes and says why", async () => {
    await stubApi("owner");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    renderMembers();
    expect(await screen.findByRole("status")).toHaveTextContent(
      /only be managed online/i,
    );
  });
});

describe("members screen on desktop", () => {
  it("renders in the panel without a back link", async () => {
    await stubApi("owner");
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    renderMembers();
    await screen.findByRole("listitem", { name: /Bob/ });
    const page = document.querySelector(".members");
    expect(page).toHaveAttribute("data-layout", "desktop");
    expect(document.querySelector(".members__back")).toBeNull();
    expect(document.querySelector(".trip-shell__panel .members")).not.toBeNull();
  });

  it("keeps the back link on phones", async () => {
    await stubApi("owner");
    renderMembers();
    await screen.findByRole("listitem", { name: /Bob/ });
    expect(document.querySelector(".members")).toHaveAttribute("data-layout", "phone");
    expect(document.querySelector(".members__back")).not.toBeNull();
  });
});

describe("Where I've been switch", () => {
  const ME_URL = `/api/trips/${TRIP_ID}/members/me`;
  const NAME = "Count in Where I've been";

  it("shows my current value and saves a switch-off, then refreshes the visited map", async () => {
    const { calls } = await stubApi("owner");
    const invalidate = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    const user = userEvent.setup();
    renderMembers();
    const toggle = await screen.findByRole("switch", { name: NAME });
    await waitFor(() => expect(toggle).toBeChecked());
    await user.click(toggle);
    await waitFor(() =>
      expect(calls).toContainEqual({ method: "PATCH", url: ME_URL, body: { count_in_visited: false } }),
    );
    await waitFor(() => expect(toggle).not.toBeChecked());
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: visitedQueryKey })),
    );
  });

  it("shows an unchecked switch when I left this trip out", async () => {
    await stubApi("editor", {
      [`GET ${ME_URL}`]: () => Response.json({ role: "editor", count_in_visited: false }),
    });
    renderMembers();
    const toggle = await screen.findByRole("switch", { name: NAME });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
  });

  it("lets a viewer use it", async () => {
    const { calls } = await stubApi("viewer");
    const user = userEvent.setup();
    renderMembers();
    const toggle = await screen.findByRole("switch", { name: NAME });
    await waitFor(() => expect(toggle).toBeEnabled());
    await user.click(toggle);
    await waitFor(() =>
      expect(calls).toContainEqual({ method: "PATCH", url: ME_URL, body: { count_in_visited: false } }),
    );
  });

  it("reverts and shows an error when saving fails", async () => {
    await stubApi("owner", {
      [`PATCH ${ME_URL}`]: err(500, "server_error", "Boom"),
    });
    const user = userEvent.setup();
    renderMembers();
    const toggle = await screen.findByRole("switch", { name: NAME });
    await waitFor(() => expect(toggle).toBeEnabled());
    await user.click(toggle);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await waitFor(() => expect(toggle).toBeChecked());
  });

  it("shows a load error with a retry that refetches and enables the switch", async () => {
    let fail = true;
    let gets = 0;
    await stubApi("owner", {
      [`GET ${ME_URL}`]: () => {
        gets += 1;
        return fail
          ? Response.json({ error: { code: "server_error", message: "Boom" } }, { status: 500 })
          : Response.json({ role: "owner", count_in_visited: true });
      },
    });
    const user = userEvent.setup();
    renderMembers();
    const toggle = await screen.findByRole("switch", { name: NAME });
    const alert = await screen.findByText("Could not load this setting.");
    expect(alert).toHaveAttribute("role", "alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(toggle).toBeDisabled();
    fail = false;
    const before = gets;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(gets).toBeGreaterThan(before));
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(screen.queryByText("Could not load this setting.")).not.toBeInTheDocument();
    await waitFor(() => expect(toggle).toHaveFocus());
  });

  it("keeps the retry button focusable while busy and ignores a second click", async () => {
    let gets = 0;
    let release: () => void = () => {};
    await stubApi("owner", {
      [`GET ${ME_URL}`]: () => {
        gets += 1;
        return Response.json({ error: { code: "server_error", message: "Boom" } }, { status: 500 });
      },
    });
    const user = userEvent.setup();
    renderMembers();
    const retry = await screen.findByRole("button", { name: "Try again" });
    const original = globalThis.fetch;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      url === ME_URL && (init?.method ?? "GET") === "GET"
        ? gate.then(() => original(url, init))
        : original(url, init),
    );
    const before = gets;
    retry.focus();
    await user.click(retry);
    await waitFor(() => expect(retry).toHaveAttribute("aria-busy", "true"));
    expect(retry).not.toBeDisabled();
    expect(retry).toHaveFocus();
    await user.click(retry);
    release();
    await waitFor(() => expect(gets).toBe(before + 1));
  });

  it("shows no error when a background refetch fails while the setting is loaded", async () => {
    let fail = false;
    await stubApi("owner", {
      [`GET ${ME_URL}`]: () =>
        fail
          ? Response.json({ error: { code: "server_error", message: "Boom" } }, { status: 500 })
          : Response.json({ role: "owner", count_in_visited: true }),
    });
    renderMembers();
    const toggle = await screen.findByRole("switch", { name: NAME });
    await waitFor(() => expect(toggle).toBeEnabled());
    fail = true;
    await lastClient.refetchQueries({ queryKey: ["trips", TRIP_ID, "members", "me"] });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Could not load this setting.")).not.toBeInTheDocument();
    expect(toggle).toBeEnabled();
  });

  it("announces a second failure with a new alert and does not steal focus on a later background success", async () => {
    let fail = true;
    await stubApi("owner", {
      [`GET ${ME_URL}`]: () =>
        fail
          ? Response.json({ error: { code: "server_error", message: "Boom" } }, { status: 500 })
          : Response.json({ role: "owner", count_in_visited: true }),
    });
    const user = userEvent.setup();
    renderMembers();
    const toggle = await screen.findByRole("switch", { name: NAME });
    const first = await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("alert")).not.toBe(first));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    const email = screen.getByLabelText("Email");
    email.focus();
    fail = false;
    await lastClient.refetchQueries({ queryKey: ["trips", TRIP_ID, "members", "me"] });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(email).toHaveFocus();
  });

  it("is disabled offline with a needs-a-connection hint", async () => {
    await stubApi("owner");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    renderMembers();
    const toggle = await screen.findByRole("switch", { name: NAME });
    expect(toggle).toBeDisabled();
    expect(screen.getByText("Needs a connection to change.")).toBeInTheDocument();
  });
});

describe("invite link warning in remove and demote", () => {
  const link = (role: "editor" | "viewer", extra: Record<string, unknown> = {}) => ({
    id: `l-${role}`,
    role,
    expires_at: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    max_uses: 20,
    use_count: 1,
    created_at: "2026-11-09T10:00:00Z",
    members: [],
    ...extra,
  });
  const withLinks = (links: unknown[]) => ({
    [`GET /api/trips/${TRIP_ID}/invite-links`]: () => Response.json(links),
  });

  it("names an active link in the remove dialog and revokes it from there", async () => {
    const { calls } = await stubApi("owner", withLinks([link("editor")]));
    const user = userEvent.setup();
    renderMembers();
    await screen.findByRole("listitem", { name: "Editor link" });
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/still lets this person join again/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Get a new Editor link" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Revoke the Editor link" }));
    expect(calls).toContainEqual({
      method: "DELETE",
      url: `/api/trips/${TRIP_ID}/invite-links/l-editor`,
      body: undefined,
    });
  });

  it("leaves the remove dialog unchanged without an active link", async () => {
    await stubApi("owner", withLinks([link("editor", { max_uses: 1, use_count: 1 })]));
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).queryByText(/still lets this person join again/)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /Revoke/ })).not.toBeInTheDocument();
  });

  it("asks before demoting when an active link grants a higher role, and applies on confirm", async () => {
    const { calls } = await stubApi("owner", withLinks([link("editor")]));
    const user = userEvent.setup();
    renderMembers();
    await screen.findByRole("listitem", { name: "Editor link" });
    await user.selectOptions(await screen.findByLabelText("Role for Bob"), "viewer");
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/higher role/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Change role" }));
    expect(calls).toContainEqual({
      method: "PATCH",
      url: `/api/trips/${TRIP_ID}/members/u2`,
      body: { role: "viewer" },
    });
  });

  it("waits for the link list before demoting and then shows the warning", async () => {
    let resolveLinks: (r: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      resolveLinks = resolve;
    });
    const { calls } = await stubApi("owner", {
      [`GET /api/trips/${TRIP_ID}/invite-links`]: () => pending as never,
    });
    const user = userEvent.setup();
    renderMembers();
    await user.selectOptions(await screen.findByLabelText("Role for Bob"), "viewer");
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Checking invite links…")).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Change role" });
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
    resolveLinks(Response.json([link("editor")]));
    expect(await within(dialog).findByText(/higher role/)).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Change role" }));
    expect(calls).toContainEqual({
      method: "PATCH",
      url: `/api/trips/${TRIP_ID}/members/u2`,
      body: { role: "viewer" },
    });
  });

  it("keeps the demotion confirm disabled when going offline before the link list loaded", async () => {
    const { calls } = await stubApi("owner", {
      [`GET /api/trips/${TRIP_ID}/invite-links`]: () => new Promise<Response>(() => {}) as never,
    });
    const user = userEvent.setup();
    renderMembers();
    await user.selectOptions(await screen.findByLabelText("Role for Bob"), "viewer");
    const dialog = await screen.findByRole("alertdialog");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    expect(await within(dialog).findByText("Connect to manage invite links.")).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Change role" });
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("demotes without a dialog when no active link grants a higher role", async () => {
    const { calls } = await stubApi("owner", withLinks([link("viewer")]));
    const user = userEvent.setup();
    renderMembers();
    await screen.findByRole("listitem", { name: "Viewer link" });
    await user.selectOptions(await screen.findByLabelText("Role for Bob"), "viewer");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(calls).toContainEqual({
      method: "PATCH",
      url: `/api/trips/${TRIP_ID}/members/u2`,
      body: { role: "viewer" },
    });
  });
});

describe("invite link dialog focus and status", () => {
  const live = {
    id: "l-editor",
    role: "editor",
    expires_at: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    max_uses: 20,
    use_count: 1,
    created_at: "2026-11-09T10:00:00Z",
    members: [],
  };

  it("keeps focus inside the dialog after Revoke removes the row", async () => {
    await stubApi("owner", {
      [`GET /api/trips/${TRIP_ID}/invite-links`]: () => Response.json([live]),
    });
    const user = userEvent.setup();
    renderMembers();
    await screen.findByRole("listitem", { name: "Editor link" });
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Revoke the Editor link" }));
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
  });

  it("says when the invite links are being checked", async () => {
    await stubApi("owner", {
      [`GET /api/trips/${TRIP_ID}/invite-links`]: () => new Promise<Response>(() => {}) as never,
    });
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Checking invite links…")).toBeInTheDocument();
  });
});

describe("invite link dialog rotate, offline and load failure", () => {
  const live = {
    id: "l-editor",
    role: "editor",
    expires_at: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    max_uses: 20,
    use_count: 1,
    created_at: "2026-11-09T10:00:00Z",
    members: [],
  };
  const links = { [`GET /api/trips/${TRIP_ID}/invite-links`]: () => Response.json([live]) };

  it("returns focus into the dialog after New link and closing the sheet", async () => {
    const { calls } = await stubApi("owner", {
      ...links,
      [`POST /api/trips/${TRIP_ID}/invite-links/l-editor/rotate`]: () =>
        Response.json({
          ...live,
          id: "l-new",
          token: "tok-secret",
          url: "https://rumbo.example/join/tok-secret",
        }),
    });
    const user = userEvent.setup();
    renderMembers();
    await screen.findByRole("listitem", { name: "Editor link" });
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Get a new Editor link" }));
    expect(calls).toContainEqual({
      method: "POST",
      url: `/api/trips/${TRIP_ID}/invite-links/l-editor/rotate`,
      body: undefined,
    });
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Done" })).not.toBeInTheDocument());
    expect(document.activeElement).not.toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("says it needs a connection and disables Revoke and New link offline", async () => {
    await stubApi("owner", links);
    const user = userEvent.setup();
    renderMembers();
    await screen.findByRole("listitem", { name: "Editor link" });
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    const dialog = await screen.findByRole("alertdialog");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    expect(await within(dialog).findByText("Connect to manage invite links.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Revoke the Editor link" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Get a new Editor link" })).toBeDisabled();
  });

  it("says when the invite links could not be checked", async () => {
    await stubApi("owner", {
      [`GET /api/trips/${TRIP_ID}/invite-links`]: () => Response.json({ detail: "x" }, { status: 500 }),
    });
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Remove Bob" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText("Could not check the invite links.")).toBeInTheDocument();
  });
});
