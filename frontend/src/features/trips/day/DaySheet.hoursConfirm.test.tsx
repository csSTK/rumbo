import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import type { Issue } from "../api";
import { useDays } from "../hooks";
import { seedItinerary, type SeedStop } from "../testSeed";
import { DaySheet } from "./DaySheet";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";

const stop: SeedStop = {
  id: "s1",
  position: 0,
  place_id: "p1",
  place: { id: "p1", name: "Museum", longitude: 0, latitude: 0, country_code: "ES" },
  kind: "sight",
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: "manual",
  version: 1,
};

const issue = (code: Issue["code"]): Issue => ({ severity: "warning", day_id: "d1", stop_id: "s1", code, message: `${code} here` });

async function setup(role: "editor" | "viewer", code: Issue["code"]) {
  await seedItinerary({ id: T, title: "Trip", start_date: "2026-11-09", end_date: "2026-11-09", travel_style: "city_trip", version: 1, created_at: NOW, updated_at: NOW }, role, [
    { id: "d1", trip_id: T, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [stop] },
    { id: "d2", trip_id: T, position: 1, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [] },
  ]);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("offline"))));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Sheet({ selectedId, issues }: { selectedId: string; issues: Issue[] }) {
    const days = useDays(T);
    if (!days) return null;
    return (
      <DaySheet tripId={T} days={days} selectedId={selectedId} onSelect={vi.fn()} canEdit={role !== "viewer"} role={role} legs={[]} travelStyle="city_trip"
        issues={issues} dailyBudget={null} onRetryLegs={vi.fn()} retryingLegs={false} onPoiMarkers={vi.fn()} onChargerMarkers={vi.fn()} onPollMarkers={vi.fn()}
        planView="days" onPlanViewChange={vi.fn()} openStayId={null} onOpenStay={vi.fn()} />
    );
  }
  const ui = (selectedId: string, issues = [issue(code)]) => (
    <QueryClientProvider client={client}>
      <Sheet selectedId={selectedId} issues={issues} />
    </QueryClientProvider>
  );
  const view = render(ui("d1"));
  return (selectedId: string, issues?: Issue[]) => view.rerender(ui(selectedId, issues));
}

const notice = () => document.querySelector<HTMLElement>(".hours-notice[role=status]")!;
const chip = () => screen.queryByRole("button", { name: /^Warning: / });
const confirm = () => screen.queryByRole("button", { name: "It's open / I've booked" });

describe("DaySheet open confirmation from a warning", () => {
  it.each(["closed", "closed_all_day", "closes_during_visit"] as const)("confirms a %s warning offline, which then disappears", async (code) => {
    await setup("editor", code);
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(confirm()!);
    await vi.waitFor(() => expect(chip()).not.toBeInTheDocument());
    expect((await db.stops.get("s1"))?.hours_confirmed_for).toBe("2026-11-09");
    expect((await db.outbox.get("stops:s1"))?.data).toEqual({ hours_confirmed_for: "2026-11-09" });
  });

  it("names the confirmed stop with an Undo, and on undo announces it and focuses the returned warning", async () => {
    await setup("editor", "closed");
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    const region = notice();
    expect(region).toBeEmptyDOMElement();
    await userEvent.click(confirm()!);
    const undo = await screen.findByRole("button", { name: "Undo confirmation that Museum is open" });
    expect(notice()).toBe(region);
    expect(region).toHaveTextContent("Museum: Confirmed as open");
    await vi.waitFor(() => expect(undo).toHaveFocus());

    await userEvent.click(undo);
    await vi.waitFor(() => expect(chip()).toHaveFocus());
    expect((await db.stops.get("s1"))?.hours_confirmed_for).toBeNull();
    expect(region).toHaveTextContent("Museum: Confirmation undone");
    expect(screen.getByText("Museum: Confirmation undone")).toHaveClass("visually-hidden");
  });

  it("shows and focuses the undone line when the warning does not come back", async () => {
    const view = await setup("editor", "closed");
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(confirm()!);
    const undo = await screen.findByRole("button", { name: "Undo confirmation that Museum is open" });
    view("d1", []);
    await userEvent.click(undo);
    await vi.waitFor(() => expect(notice()).toHaveFocus());
    expect(chip()).not.toBeInTheDocument();
    expect(screen.getByText("Museum: Confirmation undone")).not.toHaveClass("visually-hidden");
  });

  it("drops the line for good once the confirmation is undone elsewhere", async () => {
    await setup("editor", "closed");
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(confirm()!);
    await screen.findByRole("button", { name: "Undo confirmation that Museum is open" });
    await db.stops.update("s1", { hours_confirmed_for: null });
    await vi.waitFor(() => expect(notice()).toBeEmptyDOMElement());
    await db.stops.update("s1", { hours_confirmed_for: "2026-11-09" });
    await vi.waitFor(() => expect(chip()).not.toBeInTheDocument());
    expect(notice()).toBeEmptyDOMElement();
  });

  it("drops the line when the open day changes and does not bring it back", async () => {
    const select = await setup("editor", "closed");
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(confirm()!);
    await screen.findByRole("button", { name: "Undo confirmation that Museum is open" });
    select("d2");
    await vi.waitFor(() => expect(screen.queryByText(/Museum: Confirmed as open/)).not.toBeInTheDocument());
    select("d1");
    await screen.findByRole("button", { name: "Details for Museum" });
    expect(screen.queryByText(/Museum: Confirmed as open/)).not.toBeInTheDocument();
  });

  it("offers no confirmation for other warnings", async () => {
    await setup("editor", "day_overfull");
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    expect(confirm()).not.toBeInTheDocument();
  });

  it("offers a viewer no control", async () => {
    await setup("viewer", "closed");
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    expect(confirm()).not.toBeInTheDocument();
  });
});
