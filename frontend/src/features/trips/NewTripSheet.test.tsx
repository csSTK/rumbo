import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../shared/offline/db";
import { NewTripSheet } from "./NewTripSheet";

const markerSpy = vi.fn();
vi.mock("../map/TripMap", () => ({
  default: ({ markers }: { markers: { name: string }[] }) => {
    markerSpy(markers);
    return <div data-testid="map">{markers.map((m) => m.name).join(",")}</div>;
  },
}));

const porto = {
  id: "p-porto",
  name: "Porto",
  longitude: -8.61,
  latitude: 41.15,
  address: "Porto, Portugal",
  country_code: "PT",
  timezone: "Europe/Lisbon",
  category: "city",
};

let searchStatus = 200;
beforeEach(async () => {
  await db.clearAll();
  searchStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.startsWith("/api/places/search")) {
        return Promise.resolve(
          searchStatus === 200
            ? Response.json([porto])
            : Response.json({ code: "x", message: "nope" }, { status: searchStatus }),
        );
      }
      return Promise.resolve(Response.json({ code: "nf", message: url }, { status: 404 }));
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup() {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <NewTripSheet onClose={onClose} onCreated={onCreated} />
    </QueryClientProvider>,
  );
  return { onClose, onCreated, user: userEvent.setup() };
}

async function stops() {
  return (await db.outbox.toArray()).filter((e) => e.table === "stops");
}

describe("NewTripSheet", () => {
  it("creates a trip titled after the picked place with Day 1 and that place as first stop", async () => {
    const { user, onCreated } = setup();
    const dialog = screen.getByRole("dialog", { name: "Where to?" });
    await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Por");
    await user.click(await within(dialog).findByRole("button", { name: /Porto/ }));
    expect(await screen.findByTestId("map")).toHaveTextContent("Porto");
    await user.click(within(dialog).getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    const trips = (await db.outbox.toArray()).filter((e) => e.table === "trips");
    expect(trips).toHaveLength(1);
    expect(trips[0].data).toMatchObject({ title: "Porto", travel_style: "road_trip" });
    expect(onCreated).toHaveBeenCalledWith(trips[0].id);
    expect(await stops()).toHaveLength(1);
    expect((await db.outbox.toArray()).filter((e) => e.table === "days")).toHaveLength(1);
  });

  it("without a place the trip is called New trip and has no stop", async () => {
    const { user, onCreated } = setup();
    await user.click(screen.getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const trips = (await db.outbox.toArray()).filter((e) => e.table === "trips");
    expect(trips[0].data).toMatchObject({ title: "New trip" });
    expect(await stops()).toHaveLength(0);
  });

  it("offers every travel style and saves the chosen one with optional dates", async () => {
    const { user, onCreated } = setup();
    await user.click(screen.getByRole("radio", { name: "City trip" }));
    await user.type(screen.getByLabelText("From"), "2027-06-01");
    await user.type(screen.getByLabelText("To"), "2027-06-04");
    expect(screen.getByRole("radio", { name: "Backpacking" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const trips = (await db.outbox.toArray()).filter((e) => e.table === "trips");
    expect(trips[0].data).toMatchObject({
      travel_style: "city_trip",
      start_date: "2027-06-01",
      end_date: "2027-06-04",
      vehicle_profile: null,
    });
  });

  it("rejects an end date before the start date", async () => {
    const { user, onCreated } = setup();
    await user.type(screen.getByLabelText("From"), "2027-06-04");
    await user.type(screen.getByLabelText("To"), "2027-06-01");
    await user.click(screen.getByRole("button", { name: "Create trip" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/end date/i);
    expect(onCreated).not.toHaveBeenCalled();
    expect(await db.outbox.toArray()).toHaveLength(0);
  });

  it("says name, budget and members can be set later", () => {
    setup();
    expect(screen.getByText("Name, budget and members can be set later.")).toBeInTheDocument();
  });

  it("explains when place search is not configured", async () => {
    searchStatus = 503;
    const { user } = setup();
    await user.type(screen.getByRole("searchbox", { name: "Where to?" }), "Por");
    expect(await screen.findByRole("alert")).toHaveTextContent(/not available|not configured/i);
  });

  it("disables place search offline and still creates the trip", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { user, onCreated } = setup();
    expect(screen.getByRole("searchbox", { name: "Where to?" })).toBeDisabled();
    expect(screen.getByText("Place search needs a connection.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const outbox = await db.outbox.toArray();
    const trip = outbox.find((e) => e.table === "trips")!;
    const day = outbox.find((e) => e.table === "days")!;
    expect(outbox.map((e) => e.table).sort()).toEqual(["days", "trips"]);
    expect(day.data.trip_id).toBe(trip.id);
  });

  it("links trip, day and first stop in the outbox", async () => {
    const { user, onCreated } = setup();
    await user.type(screen.getByRole("searchbox", { name: "Where to?" }), "Por");
    await user.click(await screen.findByRole("button", { name: /Porto/ }));
    await user.click(screen.getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const outbox = await db.outbox.toArray();
    const trip = outbox.find((e) => e.table === "trips")!;
    const day = outbox.find((e) => e.table === "days")!;
    const stop = outbox.find((e) => e.table === "stops")!;
    expect(day.data.trip_id).toBe(trip.id);
    expect(stop.data).toMatchObject({ day_id: day.id, place_id: "p-porto" });
  });

  it("creates exactly one trip and one Day 1 when Create trip is clicked twice", async () => {
    const { user, onCreated } = setup();
    await user.dblClick(screen.getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    // Let any (unguarded) second write finish before counting.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const outbox = await db.outbox.toArray();
    expect(outbox.filter((e) => e.table === "trips")).toHaveLength(1);
    expect(outbox.filter((e) => e.table === "days")).toHaveLength(1);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape and on Cancel", async () => {
    const { user, onClose } = setup();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("explains a city trip plans inside the picked place and creates empty days without a stop", async () => {
    const { user, onCreated } = setup();
    await user.click(screen.getByRole("radio", { name: "City trip" }));
    await user.type(screen.getByRole("searchbox", { name: "Where to?" }), "Por");
    await user.click(await screen.findByRole("button", { name: /Porto/ }));
    expect(screen.getByText("We'll plan inside Porto.")).toBeInTheDocument();
    await user.type(screen.getByLabelText("From"), "2027-06-01");
    await user.type(screen.getByLabelText("To"), "2027-06-03");
    await user.click(screen.getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const outbox = await db.outbox.toArray();
    expect(outbox.find((e) => e.table === "trips")!.data).toMatchObject({ destination_place_id: "p-porto" });
    expect(outbox.filter((e) => e.table === "days")).toHaveLength(3);
    expect(outbox.filter((e) => e.table === "stops")).toHaveLength(0);
  });

  it("does not show the city copy for other travel styles", async () => {
    const { user } = setup();
    await user.type(screen.getByRole("searchbox", { name: "Where to?" }), "Por");
    await user.click(await screen.findByRole("button", { name: /Porto/ }));
    expect(screen.queryByText(/We'll plan inside/)).not.toBeInTheDocument();
  });

  it("hints when the date range is longer than 60 days", async () => {
    const { user } = setup();
    await user.type(screen.getByLabelText("From"), "2027-01-01");
    await user.type(screen.getByLabelText("To"), "2027-06-01");
    expect(screen.getByText(/first 60 days/i)).toBeInTheDocument();
  });
});
