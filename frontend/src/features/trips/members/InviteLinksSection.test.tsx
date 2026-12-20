import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppRouter } from "../../../app/router";
import { i18n } from "../../../shared/i18n";
import { db } from "../../../shared/offline/db";

vi.mock("../../map/LazyTripMap", () => ({ default: () => null }));

afterEach(() => {
  delete (navigator as { share?: unknown }).share;
  delete (navigator as { clipboard?: unknown }).clipboard;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TRIP_ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "tok_secret_abcdefghijklmnopqrstuvwxyz0123456789";
const URL_ = `https://rumbo.example/join/${TOKEN}`;
type Role = "owner" | "editor" | "viewer";

const future = (days: number) =>
  new Date(Date.now() + days * 86400_000).toISOString();

const editorLink = {
  id: "l1",
  role: "editor",
  expires_at: future(5),
  max_uses: 20,
  use_count: 1,
  created_at: "2026-12-10T10:00:00Z",
  members: [{ user_id: "u2", email: "bob@example.com", display_name: "Bob" }],
};
const viewerLink = { ...editorLink, id: "l2", role: "viewer", members: [] };

interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

async function setup(
  myRole: Role,
  links: unknown[] = [editorLink],
  opts: { rotateStatus?: number } = {},
) {
  await db.clearAll();
  await db.setMeta("cursor", "c0");
  await db.trips.put({
    id: TRIP_ID, title: "Lofoten", start_date: null, end_date: null, travel_style: "road_trip",
    vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
    daily_budget_currency: null, cover_image_url: null, version: 1,
    created_at: "2026-11-09T10:00:00Z", updated_at: "2026-11-09T10:00:00Z", deleted_at: null,
  } as never);
  await db.memberships.put({ trip_id: TRIP_ID, role: myRole });
  const calls: Call[] = [];
  const state = { links };
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const key = `${method} ${url}`;
    if (method !== "GET")
      calls.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const base = `/api/trips/${TRIP_ID}`;
    if (key === "GET /api/auth/me")
      return Promise.resolve(Response.json({ id: "u1", email: "ada@example.com", display_name: null }));
    if (key === `GET ${base}/members`)
      return Promise.resolve(Response.json([
        { user_id: "u1", email: "ada@example.com", display_name: "Ada", role: myRole },
        { user_id: "u2", email: "bob@example.com", display_name: "Bob", role: "editor" },
      ]));
    if (key === `GET ${base}/invites`) return Promise.resolve(Response.json([]));
    if (key === `GET ${base}/members/me`)
      return Promise.resolve(Response.json({ role: "owner", count_in_visited: true }));
    if (key === `GET ${base}/invite-links`) return Promise.resolve(Response.json(state.links));
    if (key === `POST ${base}/invite-links`)
      return Promise.resolve(Response.json(
        { ...editorLink, id: "l3", members: undefined, token: TOKEN, url: URL_ }, { status: 201 }));
    if (key === `POST ${base}/invite-links/l1/rotate`) {
      if (opts.rotateStatus === 404)
        return Promise.resolve(Response.json({ detail: "Invite link not found" }, { status: 404 }));
      return Promise.resolve(Response.json({ ...editorLink, token: TOKEN, url: URL_ }));
    }
    if (key === `DELETE ${base}/invite-links/l1`) {
      state.links = [];
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.reject(new Error(`unexpected ${key}`));
  });
  vi.stubGlobal("fetch", fn);
  return { calls, state };
}

function renderMembers() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter(
    client,
    createMemoryHistory({ initialEntries: [`/trips/${TRIP_ID}/members`] }),
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

describe("invite link section", () => {
  it.each(["editor", "viewer"] as const)("is hidden for a %s", async (role) => {
    await setup(role);
    renderMembers();
    await screen.findByRole("listitem", { name: /Bob/ });
    expect(screen.queryByRole("heading", { name: "Invite link" })).toBeNull();
  });

  it("shows each active link with role, expiry, uses and the members who joined", async () => {
    await setup("owner");
    renderMembers();
    const link = await screen.findByRole("listitem", { name: /Editor link/ });
    expect(within(link).getByText(/Expires in 5 days/)).toBeInTheDocument();
    expect(within(link).getByText("1 of 20 used")).toBeInTheDocument();
    expect(within(link).getByText("Bob")).toBeInTheDocument();
    expect(within(link).getByRole("button", { name: /Rotate/ })).toBeInTheDocument();
    expect(within(link).getByRole("button", { name: /Revoke/ })).toBeInTheDocument();
  });

  it("creates with the defaults, shows the link once with Copy and hides Share without navigator.share", async () => {
    const { calls } = await setup("owner", []);
    expect("share" in navigator).toBe(false);
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Create invite link" }));
    const sheet = await screen.findByRole("dialog");
    await user.click(within(sheet).getByRole("button", { name: "Create link" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: "POST",
        url: `/api/trips/${TRIP_ID}/invite-links`,
        body: { role: "editor", expires_in_days: 7, max_uses: 20 },
      }),
    );
    expect(await within(sheet).findByDisplayValue(URL_)).toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Share" })).toBeNull();
    await user.click(within(sheet).getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith(URL_);
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    expect(screen.queryByDisplayValue(URL_)).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("offers Share when navigator.share exists and never stores the token", async () => {
    await setup("owner", []);
    const share = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    const user = userEvent.setup();
    const client = renderMembers();
    await user.click(await screen.findByRole("button", { name: "Create invite link" }));
    const sheet = await screen.findByRole("dialog");
    await user.click(within(sheet).getByRole("button", { name: "Create link" }));
    await user.click(await within(sheet).findByRole("button", { name: "Share" }));
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: URL_ }));
    const meta = JSON.stringify(await db.meta.toArray());
    expect(meta).not.toContain(TOKEN);
    expect(meta).not.toContain("/join/");
    expect(JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data))).not.toContain(TOKEN);
  });

  it("stores only whitelisted link fields", async () => {
    await setup("owner", [{ ...editorLink, token: TOKEN, url: URL_, token_hash: "h", members: [{ ...editorLink.members[0], token: TOKEN }] }]);
    renderMembers();
    await screen.findByRole("listitem", { name: /Editor link/ });
    await waitFor(async () => expect(await db.getMeta(`invite-links:${TRIP_ID}`)).toEqual([editorLink]));
    const meta = JSON.stringify(await db.meta.toArray());
    expect(meta).not.toContain(TOKEN);
    expect(meta).not.toContain("token_hash");
  });

  it("shows an expired stored link as expired, not as one day left", async () => {
    await setup("owner");
    await db.setMeta(`invite-links:${TRIP_ID}`, [{ ...editorLink, expires_at: "2020-01-01T00:00:00Z" }]);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    renderMembers();
    const link = await screen.findByRole("listitem", { name: /Editor link/ });
    expect(within(link).getByText("Expired")).toBeInTheDocument();
    expect(within(link).queryByText(/Expires in/)).toBeNull();
  });

  it("disables Create in the open sheet when the device goes offline", async () => {
    await setup("owner", []);
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Create invite link" }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByRole("button", { name: "Create link" })).toBeEnabled();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    await waitFor(() => expect(within(sheet).getByRole("button", { name: "Create link" })).toBeDisabled());
  });

  it("keeps the token out of the query and mutation caches after create and rotate", async () => {
    await setup("owner", []);
    const user = userEvent.setup();
    const client = renderMembers();
    const leaks = () =>
      JSON.stringify([
        ...client.getQueryCache().getAll().map((q) => q.state.data),
        ...client.getMutationCache().getAll().map((m) => [m.state.data, m.state.variables]),
      ]);
    await user.click(await screen.findByRole("button", { name: "Create invite link" }));
    const sheet = await screen.findByRole("dialog");
    await user.click(within(sheet).getByRole("button", { name: "Create link" }));
    await within(sheet).findByDisplayValue(URL_);
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(leaks()).not.toContain(TOKEN);
    expect(leaks()).not.toContain("/join/");
  });

  it("keeps the token out of the caches after rotate", async () => {
    await setup("owner");
    const user = userEvent.setup();
    const client = renderMembers();
    const link = await screen.findByRole("listitem", { name: /Editor link/ });
    await user.click(within(link).getByRole("button", { name: /Rotate/ }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Rotate" }));
    const sheet = await screen.findByRole("dialog");
    await within(sheet).findByDisplayValue(URL_);
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const all = JSON.stringify([
      ...client.getQueryCache().getAll().map((q) => q.state.data),
      ...client.getMutationCache().getAll().map((m) => [m.state.data, m.state.variables]),
    ]);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain("/join/");
  });

  it("does not offer a role that already has an active link", async () => {
    await setup("owner", [editorLink]);
    const user = userEvent.setup();
    renderMembers();
    await user.click(await screen.findByRole("button", { name: "Create invite link" }));
    const sheet = await screen.findByRole("dialog");
    const options = within(within(sheet).getByLabelText("Role")).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Viewer"]);
  });

  it("renders in German", async () => {
    await setup("owner");
    await i18n.changeLanguage("de");
    renderMembers();
    const link = await screen.findByRole("listitem", { name: /Link als Bearbeiter/ });
    expect(within(link).getByText("1 von 20 genutzt")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Einladungslink" })).toBeInTheDocument();
  });

  it("hides Create when both roles have a link", async () => {
    await setup("owner", [editorLink, viewerLink]);
    renderMembers();
    await screen.findByRole("listitem", { name: /Viewer link/ });
    expect(screen.queryByRole("button", { name: "Create invite link" })).toBeNull();
  });

  it("asks before rotating, then rotates and shows the new link; cancel calls nothing", async () => {
    const { calls } = await setup("owner");
    const user = userEvent.setup();
    renderMembers();
    const link = await screen.findByRole("listitem", { name: /Editor link/ });
    await user.click(within(link).getByRole("button", { name: /Rotate/ }));
    let dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(calls).toEqual([]);
    await user.click(within(link).getByRole("button", { name: /Rotate/ }));
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Rotate" }));
    expect(await screen.findByDisplayValue(URL_)).toBeInTheDocument();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST /api/trips/${TRIP_ID}/invite-links/l1/rotate`,
    ]);
  });

  it("asks before revoking, then revokes and refreshes the list; cancel calls nothing", async () => {
    const { calls } = await setup("owner");
    const user = userEvent.setup();
    renderMembers();
    const link = await screen.findByRole("listitem", { name: /Editor link/ });
    await user.click(within(link).getByRole("button", { name: /Revoke/ }));
    let dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(calls).toEqual([]);
    await user.click(within(link).getByRole("button", { name: /Revoke/ }));
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: /Editor link/ })).toBeNull());
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `DELETE /api/trips/${TRIP_ID}/invite-links/l1`,
    ]);
  });

  it("shows a rotate of a dead link as an error and refreshes", async () => {
    await setup("owner", [editorLink], { rotateStatus: 404 });
    const user = userEvent.setup();
    renderMembers();
    const link = await screen.findByRole("listitem", { name: /Editor link/ });
    await user.click(within(link).getByRole("button", { name: /Rotate/ }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Rotate" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("offline renders the stored list and disables create, rotate and revoke", async () => {
    await setup("owner");
    await db.setMeta(`invite-links:${TRIP_ID}`, [editorLink]);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    renderMembers();
    const link = await screen.findByRole("listitem", { name: /Editor link/ });
    expect(within(link).getByText("Bob")).toBeInTheDocument();
    expect(within(link).getByRole("button", { name: /Rotate/ })).toBeDisabled();
    expect(within(link).getByRole("button", { name: /Revoke/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create invite link" })).toBeDisabled();
  });

  it("keeps the last list on the device without any token", async () => {
    await setup("owner");
    renderMembers();
    await screen.findByRole("listitem", { name: /Editor link/ });
    await waitFor(async () =>
      expect(await db.getMeta(`invite-links:${TRIP_ID}`)).toEqual([editorLink]),
    );
  });
});
