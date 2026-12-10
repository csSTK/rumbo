import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { meQuery } from "../../auth/api";
import { poll } from "../../polls/testUtil";
import { membersQuery } from "../members/api";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedDay, type SeedStop } from "../testSeed";
import type { Issue } from "../api";
import { DaySheet } from "./DaySheet";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = { id: T, title: "Trip", start_date: null, end_date: null, travel_style: "city_trip", version: 1, created_at: NOW, updated_at: NOW };
const day = (id: string, position: number): SeedDay => ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [] as SeedStop[] });
const json = (body: unknown) => Promise.resolve(Response.json(body));
const noBed: Issue = { severity: "warning", day_id: "d2", stop_id: null, code: "no_overnight", message: "Day 2 has no place to sleep." };

interface Opts {
  expanded?: boolean;
  role?: "owner" | "viewer";
  polls?: ReturnType<typeof poll>[];
  onPollMarkers?: (m: unknown[]) => void;
}

async function setup(selectedId: string | null, issues: Issue[], o: Opts = {}) {
  await seedItinerary(trip, o.role ?? "owner", [day("d1", 0), day("d2", 1)], []);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url === "/api/ai-settings") return json({ active_provider: "anthropic", providers: [] });
      if (url.startsWith(`/api/trips/${T}/polls`)) return json(o.polls ?? [poll({ trip_id: T, day_id: null })]);
      if (url.startsWith(`/api/trips/${T}/planner-runs`)) return json([]);
      return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(meQuery.queryKey, { id: "u1", email: "a@x.de", display_name: "Ada", home_currency: "EUR", locale: "en", theme: "system" });
  client.setQueryData(membersQuery(T).queryKey, [{ user_id: "u1", email: "a@x.de", display_name: "Ada", role: "owner" }]);
  render(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T}
        days={await readDays(db, T)}
        selectedId={selectedId}
        onSelect={vi.fn()}
        canEdit={o.role !== "viewer"}
        role={o.role ?? "owner"}
        legs={await readLegs(db, T)}
        travelStyle="city_trip"
        issues={issues}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={o.onPollMarkers ?? vi.fn()}
        expanded={o.expanded}
      />
    </QueryClientProvider>,
  );
}

describe("DaySheet trip section", () => {
  it("shows the trip section above the itinerary with its counts and content open on the overview", async () => {
    await setup(null, [noBed]);
    
    const toggle = await screen.findByRole("button", { name: /^Trip overview · 1 warning/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("textbox", { name: "My private note" })).toBeInTheDocument();
    const addDay = await screen.findByRole("button", { name: "Add day" });
    expect(toggle.compareDocumentPosition(addDay) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the trip section reachable while a day is open, collapsed, with the open-vote count", async () => {
    await setup("d1", [noBed]);
    const toggle = await screen.findByRole("button", { name: /^Trip overview · 1 warning · 1 open vote$/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Votes" })).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("region", { name: "Votes" })).toBeInTheDocument();
    expect(screen.getAllByText(/no place to sleep/i).length).toBeGreaterThan(0);
  });

  it("counts only trip-level votes, not a day's own poll", async () => {
    await setup("d1", [], { polls: [poll({ id: "tp", trip_id: T, day_id: null }), poll({ id: "dp", trip_id: T, day_id: "d1" })] });
    expect(await screen.findByRole("button", { name: "Trip overview · 1 open vote" })).toBeInTheDocument();
  });

  it("keeps the toggle with the private note when there are no warnings or votes", async () => {
    await setup(null, [], { role: "viewer", polls: [] });
    const toggle = await screen.findByRole("button", { name: "Trip overview" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("textbox", { name: "My private note" })).toBeEnabled();
  });

  it("does not wipe the day's map markers when the trip section is toggled while a day is open", async () => {
    const onPollMarkers = vi.fn();
    await setup("d1", [], { onPollMarkers, polls: [poll({ id: "tp", trip_id: T, day_id: null }), poll({ id: "dp", trip_id: T, day_id: "d1" })] });
    const toggle = await screen.findByRole("button", { name: /^Trip overview/ });
    await vi.waitFor(() => expect(onPollMarkers.mock.lastCall?.[0]).toHaveLength(2));
    await userEvent.click(toggle);
    expect(await screen.findByRole("textbox", { name: "My private note" })).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.queryByRole("textbox", { name: "My private note" })).not.toBeInTheDocument();
    expect(onPollMarkers.mock.lastCall?.[0]).toHaveLength(2);
  });

  describe("desktop expanded panel", () => {
    it("puts the trip section in the list column while a day is open", async () => {
      await setup("d1", [noBed], { expanded: true });
      const toggle = await screen.findByRole("button", { name: /^Trip overview · 1 warning/ });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle.closest(".day-sheet__list")).not.toBeNull();
    });

    it("keeps the overview content in the detail column, without a toggle", async () => {
      await setup(null, [noBed], { expanded: true });
      const detail = await screen.findByRole("region", { name: "Day details" });
      expect(await within(detail).findByRole("textbox", { name: "My private note" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Trip overview/ })).not.toBeInTheDocument();
    });
  });
});
