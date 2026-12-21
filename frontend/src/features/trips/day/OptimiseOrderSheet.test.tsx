import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Stop } from "../api";
import { OptimiseOrderSheet } from "./OptimiseOrderSheet";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const place = (id: string, lat: number) => ({ id: `p-${id}`, name: `Place ${id}`, longitude: 0, latitude: lat, country_code: "PT", timezone: null });
const stop = (id: string, lat: number, position: number, planned: string | null = null): Stop => ({
  id,
  day_id: "d1",
  position,
  place_id: `p-${id}`,
  place: place(id, lat),
  kind: "sight",
  planned_arrival: planned,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: "manual",
  version: 1,
});

// s1 at lat 0, s2 at lat 2, s3 at lat 1: the order s1, s3, s2 is shorter.
const UNSORTED = [stop("s1", 0, 0), stop("s2", 2, 1), stop("s3", 1, 2)];

function renderSheet(stops: Stop[], fetchImpl: () => Promise<Response>, start: Stop["place"] | null = null) {
  const fetchMock = vi.fn(fetchImpl);
  vi.stubGlobal("fetch", fetchMock);
  const onApply = vi.fn();
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <OptimiseOrderSheet tripId="t1" dayId="d1" stops={stops} start={start} onApply={onApply} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { fetchMock, onApply, onClose };
}

const fail = (status: number) => () => Promise.resolve(Response.json({ code: "routing_unavailable", message: "no" }, { status }));

describe("OptimiseOrderSheet", () => {
  it("names the start place and sends its id with the matrix request", async () => {
    const { fetchMock } = renderSheet(UNSORTED, fail(503), place("home", -1));
    expect(screen.getByText("Start: Place home")).toBeInTheDocument();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ stop_ids: ["s1", "s2", "s3"], start_place_id: "p-home" });
  });

  it("shows the straight-line result when the matrix call fails, without an error dialog", async () => {
    renderSheet(UNSORTED, fail(503));
    expect(await screen.findByText("Basis: straight-line distance")).toBeInTheDocument();
    expect(screen.getByText("Current order").nextSibling).toHaveTextContent(/^334 km$/);
    expect(screen.getByText("New order").nextSibling).toHaveTextContent(/^222 km$/);
    await vi.waitFor(() => expect(screen.queryByText("Checking travel time…")).not.toBeInTheDocument());
    expect(await screen.findByText("Basis: straight-line distance")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("switches to the travel-time basis when the matrix succeeds", async () => {
    // seconds, point order s1, s2, s3: s1-s2 slow, everything else 600 s
    const d = [
      [0, 6000, 600],
      [6000, 0, 600],
      [600, 600, 0],
    ];
    const { fetchMock } = renderSheet(UNSORTED, () =>
      Promise.resolve(Response.json({ profile: "driving-car", point_ids: ["s1", "s2", "s3"], durations_s: d })),
    );
    expect(await screen.findByText("Basis: travel time")).toBeInTheDocument();
    expect(screen.queryByText(/ORS/)).not.toBeInTheDocument();
    expect(screen.getByText("Current order").nextSibling).toHaveTextContent("1 h 50 min");
    expect(screen.getByText("New order").nextSibling).toHaveTextContent("20 min");
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ stop_ids: ["s1", "s2", "s3"] });
  });

  it("keeps the straight-line result when the matrix has an unreachable leg", async () => {
    const d = [
      [0, null, 600],
      [null, 0, 600],
      [600, 600, 0],
    ];
    renderSheet(UNSORTED, () => Promise.resolve(Response.json({ profile: "driving-car", point_ids: ["s1", "s2", "s3"], durations_s: d })));
    await vi.waitFor(() => expect(screen.queryByText("Checking travel time…")).not.toBeInTheDocument());
    expect(await screen.findByText("Basis: straight-line distance")).toBeInTheDocument();
    expect(screen.getByText("New order").nextSibling).toHaveTextContent(/km$/);
  });

  it("does not call the matrix endpoint offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { fetchMock } = renderSheet(UNSORTED, fail(503));
    expect(await screen.findByText("Basis: straight-line distance")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not call the matrix endpoint for more than 26 points", () => {
    const many = Array.from({ length: 27 }, (_, i) => stop(`s${i}`, (i * 7) % 11, i));
    const { fetchMock } = renderSheet(many, fail(503));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("applies the proposed order and closes", async () => {
    const { onApply, onClose } = renderSheet(UNSORTED, fail(503));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply).toHaveBeenCalledWith(["s1", "s3", "s2"]);
    expect(onClose).toHaveBeenCalled();
  });

  it("disables Apply while the travel-time check is pending, so the shown order is the applied one", async () => {
    let resolve: (r: Response) => void = () => {};
    const { onApply } = renderSheet(UNSORTED, () => new Promise<Response>((r) => (resolve = r)));
    expect(screen.getByText("Checking travel time…")).toBeInTheDocument();
    const apply = screen.getByRole("button", { name: "Apply" });
    expect(apply).toBeDisabled();
    await userEvent.click(apply);
    expect(onApply).not.toHaveBeenCalled();
    resolve(Response.json({ profile: "driving-car", point_ids: ["s1", "s2", "s3"], durations_s: [[0, 6000, 600], [6000, 0, 600], [600, 600, 0]] }));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply).toHaveBeenCalledWith(["s1", "s3", "s2"]);
  });

  it("blocks Apply when the day's stops changed since the sheet opened", async () => {
    vi.stubGlobal("fetch", vi.fn(fail(503)));
    const onApply = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (stops: Stop[]) => (
      <QueryClientProvider client={client}>
        <OptimiseOrderSheet tripId="t1" dayId="d1" stops={stops} start={null} onApply={onApply} onClose={vi.fn()} />
      </QueryClientProvider>
    );
    const { rerender } = render(ui(UNSORTED));
    rerender(ui([...UNSORTED, stop("s4", 3, 3)]));
    expect(screen.getByText("The stops changed. Close this and open Optimise order again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
  });

  it("changes nothing on Cancel", async () => {
    const { onApply, onClose } = renderSheet(UNSORTED, fail(503));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("says the order is already best and offers no Apply", async () => {
    renderSheet([stop("s1", 0, 0), stop("s2", 1, 1), stop("s3", 2, 2)], fail(503));
    expect(screen.getByText("This day is already in the best order.")).toBeInTheDocument();
    expect(await screen.findByText("Basis: straight-line distance")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
  });

  it("shows no basis line while the travel-time matrix is still loading", async () => {
    let release: (r: Response) => void = () => {};
    renderSheet(UNSORTED, () => new Promise<Response>((resolve) => (release = resolve)));
    expect(screen.getByText("Checking travel time…")).toBeInTheDocument();
    expect(screen.queryByText(/^Basis:/)).not.toBeInTheDocument();
    release(Response.json({ profile: "driving-car", point_ids: ["s1", "s2", "s3"], durations_s: [[0, 6000, 600], [6000, 0, 600], [600, 600, 0]] }));
    expect(await screen.findByText("Basis: travel time")).toBeInTheDocument();
  });

  it("names the travel-time basis when the order is already best under the matrix", async () => {
    // Straight line prefers s1, s3, s2; under these times the current order is the cheapest.
    const d = [
      [0, 600, 9000],
      [600, 0, 600],
      [9000, 600, 0],
    ];
    renderSheet(UNSORTED, () => Promise.resolve(Response.json({ profile: "driving-car", point_ids: ["s1", "s2", "s3"], durations_s: d })));
    expect(await screen.findByText("Basis: travel time")).toBeInTheDocument();
    expect(screen.getByText("This day is already in the best order.")).toBeInTheDocument();
    expect(screen.queryByText("Basis: straight-line distance")).not.toBeInTheDocument();
  });

  it("keeps timed stops in place", async () => {
    const stops = [stop("s1", 0, 0), stop("s2", 5, 1, "2026-11-09T10:00:00Z"), stop("s3", 9, 2), stop("s4", 6, 3)];
    const { onApply } = renderSheet(stops, fail(503));
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    const order = onApply.mock.calls[0][0] as string[];
    expect(order).toEqual(["s1", "s2", "s4", "s3"]);
    expect(screen.getByText("Stops with a set time keep their place.")).toBeInTheDocument();
  });
});
