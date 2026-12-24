import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../../shared/api/apiFetch";
import { feasibilityQuery, type Issue, type Trip } from "./api";
import { useTripCheckInvalidation } from "./useTripCheckInvalidation";
import { holidaysQuery } from "../holidays/api";
import { weatherQuery } from "../weather/api";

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

describe("useTripCheckInvalidation weather and holidays", () => {
  it("refetches holidays and weather when the start date changes", async () => {
    vi.mocked(client.apiFetch).mockReset();
    vi.mocked(client.apiFetch).mockImplementation(async () => []);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    function P({ trip }: { trip: Trip }) {
      useTripCheckInvalidation("t1", trip);
      useQuery(weatherQuery("t1"));
      useQuery(holidaysQuery("t1"));
      return null;
    }
    const ui = (trip: Trip) => (
      <QueryClientProvider client={qc}><P trip={trip} /></QueryClientProvider>
    );
    const calls = (path: string) => vi.mocked(client.apiFetch).mock.calls.filter((c) => c[0] === path).length;
    const { rerender } = render(ui(base));
    await waitFor(() => expect(calls("/trips/t1/weather")).toBe(1));
    await waitFor(() => expect(calls("/trips/t1/holidays")).toBe(1));
    await waitFor(() => expect(qc.getQueryState(["trips", "t1", "holidays"])?.status).toBe("success"));
    await act(async () => rerender(ui({ ...base, title: "x" } as Trip)));
    expect(calls("/trips/t1/weather")).toBe(1);
    await act(async () => rerender(ui({ ...base, start_date: "2026-12-02" })));
    await waitFor(() => expect(calls("/trips/t1/weather")).toBe(2));
    await waitFor(() => expect(calls("/trips/t1/holidays")).toBe(2));
  });
});
