import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InvitationsSection } from "./InvitationsSection";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const invitation = {
  id: "i1",
  trip_id: "t1",
  trip_title: "Lofoten",
  role: "editor",
  invited_by_name: "Ada",
  created_at: "2026-11-10T10:00:00Z",
};

function stub(list: object[], answer: () => Response = () => Response.json({})) {
  const calls: string[] = [];
  let current = list;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url}`;
      if (key === "GET /api/invites") return Promise.resolve(Response.json(current));
      if (key.startsWith("POST /api/invites/")) {
        calls.push(key);
        current = [];
        return Promise.resolve(answer());
      }
      return Promise.resolve(Response.json({ code: "nf", message: key }, { status: 404 }));
    }),
  );
  return calls;
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <InvitationsSection />
    </QueryClientProvider>,
  );
}

describe("invitations", () => {
  it("renders nothing without invitations", async () => {
    stub([]);
    renderSection();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByText("Invitations")).not.toBeInTheDocument();
  });

  it("shows who invited you and accepts", async () => {
    const calls = stub([invitation]);
    const user = userEvent.setup();
    renderSection();
    const card = await screen.findByRole("listitem", { name: "Invitation to Lofoten" });
    expect(card).toHaveTextContent("Ada invited you as editor");
    await user.click(screen.getByRole("button", { name: "Accept invitation to Lofoten" }));
    await waitFor(() => expect(calls).toEqual(["POST /api/invites/i1/accept"]));
    await waitFor(() => expect(screen.queryByText("Invitations")).not.toBeInTheDocument());
  });

  it("declines", async () => {
    const calls = stub([invitation], () => new Response(null, { status: 204 }));
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Decline invitation to Lofoten" }));
    await waitFor(() => expect(calls).toEqual(["POST /api/invites/i1/decline"]));
    await waitFor(() => expect(screen.queryByText("Invitations")).not.toBeInTheDocument());
  });

  it("shows the server message when the invite is gone", async () => {
    stub([invitation], () =>
      Response.json({ code: "conflict", message: "This invite was revoked" }, { status: 409 }),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Accept invitation to Lofoten" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This invite was revoked");
  });
});
