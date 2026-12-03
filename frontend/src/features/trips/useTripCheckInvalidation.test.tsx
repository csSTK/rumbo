import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../../shared/api/apiFetch";
import { feasibilityQuery, type Issue, type Trip } from "./api";
import { useTripCheckInvalidation } from "./useTripCheckInvalidation";

vi.mock("../../shared/api/apiFetch", async (orig) => ({ ...(await orig<typeof client>()), apiFetch: vi.fn() }));

const base = { id: "t1", start_date: "2026-12-01", end_date: "2026-12-05", travel_style: "road_trip",
  vehicle_profile: "car", max_drive_minutes_per_day: 300, ev_range_km: null, daily_budget_minor: 5000,
  daily_budget_currency: "EUR" } as unknown as Trip;

function Probe({ trip }: { trip: Trip }) {
  useTripCheckInvalidation("t1", trip);
  const q = useQuery(feasibilityQuery("t1"));
  return <p>{q.data?.map((i) => i.message).join(",") ?? "none"}</p>;
}

describe("useTripCheckInvalidation", () => {
  beforeEach(() => vi.mocked(client.apiFetch).mockReset());

  it("refetches warnings when the daily budget changes, not for unrelated edits", async () => {
    let msg = "old";
    vi.mocked(client.apiFetch).mockImplementation(async () => [{ message: msg } as Issue]);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    const ui = (trip: Trip) => (
      <QueryClientProvider client={qc}><Probe trip={trip} /></QueryClientProvider>
    );
    const { rerender } = render(ui(base));
    await screen.findByText("old");
    expect(client.apiFetch).toHaveBeenCalledTimes(1);

    await act(async () => rerender(ui({ ...base, title: "renamed" } as Trip)));
    expect(client.apiFetch).toHaveBeenCalledTimes(1);

    msg = "new";
    await act(async () => rerender(ui({ ...base, daily_budget_minor: 100 })));
    await waitFor(() => expect(screen.getByText("new")).toBeTruthy());
    expect(client.apiFetch).toHaveBeenCalledTimes(2);
  });

  it("refetches warnings when a camper dimension changes", async () => {
    let msg = "old";
    vi.mocked(client.apiFetch).mockImplementation(async () => [{ message: msg } as Issue]);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    const ui = (trip: Trip) => (
      <QueryClientProvider client={qc}><Probe trip={trip} /></QueryClientProvider>
    );
    const { rerender } = render(ui(base));
    await screen.findByText("old");
    msg = "new";
    await act(async () => rerender(ui({ ...base, vehicle_height_m: 3.2 } as Trip)));
    await waitFor(() => expect(screen.getByText("new")).toBeTruthy());
    expect(client.apiFetch).toHaveBeenCalledTimes(2);
  });
});
