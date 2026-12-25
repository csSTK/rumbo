import "fake-indexeddb/auto";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";
import { holidaysQuery } from "../holidays/api";
import { weatherQuery } from "../weather/api";
import { useWeatherHolidayInvalidation } from "./useWeatherHolidayInvalidation";

vi.mock("../../shared/api/apiFetch", async (orig) => ({ ...(await orig<typeof client>()), apiFetch: vi.fn() }));

describe("useWeatherHolidayInvalidation", () => {
  beforeEach(async () => {
    vi.mocked(client.apiFetch).mockReset();
    vi.mocked(client.apiFetch).mockImplementation(async () => []);
    await db.clearAll();
  });

  it("refetches holidays and weather when the start date changes, not for other edits", async () => {
    await db.trips.put({ id: "t1", version: 1, deleted_at: null, title: "T", start_date: "2026-12-01" });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    function P() {
      useWeatherHolidayInvalidation("t1");
      useQuery(weatherQuery("t1"));
      useQuery(holidaysQuery("t1"));
      return null;
    }
    render(<QueryClientProvider client={qc}><P /></QueryClientProvider>);
    const calls = (path: string) => vi.mocked(client.apiFetch).mock.calls.filter((c) => c[0] === path).length;
    await waitFor(() => expect(calls("/trips/t1/weather")).toBe(1));
    await waitFor(() => expect(qc.getQueryState(["trips", "t1", "holidays"])?.status).toBe("success"));
    await db.trips.update("t1", { title: "x", version: 2 });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls("/trips/t1/weather")).toBe(1);
    await db.trips.update("t1", { start_date: "2026-12-02", version: 3 });
    await waitFor(() => expect(calls("/trips/t1/weather")).toBe(2));
    await waitFor(() => expect(calls("/trips/t1/holidays")).toBe(2));
  });
});
