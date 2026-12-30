import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../shared/offline/db";
import { readStays, readTrip } from "./local";
import { NewTripSheet } from "./NewTripSheet";

const navigate = vi.hoisted(() => vi.fn());
const syncNow = vi.hoisted(() => vi.fn(async (): Promise<string> => "ok"));
vi.mock("../../shared/offline/instance", () => ({ syncEngine: { syncNow } }));
vi.mock("@tanstack/react-router", async (orig) => ({ ...(await orig<object>()), useNavigate: () => navigate }));

const TEMPLATE = {
  id: "tpl-1",
  title: "Portugal coast",
  description: null,
  travel_style: "road_trip",
  day_count: 10,
  stay_names: ["Lisboa", "Porto"],
  preview_points: [
    [-9.1, 38.7],
    [-8.6, 41.1],
  ],
  created_at: "2026-11-01T10:00:00Z",
  updated_at: "2026-11-01T10:00:00Z",
};
let templates: unknown[] = [];
let templateBodies: unknown[] = [];

const markerSpy = vi.fn();
vi.mock("../map/TripMap", () => ({
  default: ({ markers }: { markers: { name: string }[] }) => {
    markerSpy(markers);
    return <div data-testid="map">{markers.map((m) => m.name).join(",")}</div>;
  },
}));

const lisbon = {
  id: "p-lis",
  name: "Lisbon",
  longitude: -9.14,
  latitude: 38.72,
  address: "Lisbon, Portugal",
  country_code: "PT",
  timezone: "Europe/Lisbon",
  category: "city",
  bbox: [-9.3, 38.6, -9.0, 38.8],
};
const faro = { ...lisbon, id: "p-far", name: "Faro", bbox: [-8.0, 37.0, -7.9, 37.1] };

const porto = {
  id: "p-porto",
  name: "Porto",
  longitude: -8.61,
  latitude: 41.15,
  address: "Porto, Portugal",
  country_code: "PT",
  timezone: "Europe/Lisbon",
  category: "city",
  bbox: [-8.7, 41.1, -8.5, 41.2],
};

let searchStatus = 200;
beforeEach(async () => {
  await db.clearAll();
  searchStatus = 200;
  templates = [];
  templateBodies = [];
  navigate.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/templates") return Promise.resolve(Response.json(templates));
      if (url === "/api/templates/tpl-1/trips") {
        templateBodies.push(JSON.parse(String(init?.body)));
        return Promise.resolve(Response.json({ id: "new-trip", title: "x" }, { status: 201 }));
      }
      if (url.startsWith("/api/places/search")) {
        const q = new URL(url, "http://x").searchParams.get("q") ?? "";
        if (q.startsWith("Zz"))
          return Promise.resolve(Response.json([{ ...porto, id: `p-${q}`, name: `${"Y".repeat(50)}${q}` }]));
        const found = q.startsWith("Lis") ? [lisbon] : q.startsWith("Far") ? [faro] : [porto];
        return Promise.resolve(
          searchStatus === 200
            ? Response.json(found)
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

  it("saves an optional start and end place with the trip and pins it on the map", async () => {
    const { user, onCreated } = setup();
    const dialog = screen.getByRole("dialog", { name: "Where to?" });
    await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Lis");
    await user.click(await within(dialog).findByRole("button", { name: /Lisbon/ }));
    await user.type(within(dialog).getByRole("searchbox", { name: "Start and end" }), "Por");
    await user.click(await within(dialog).findByRole("button", { name: /Porto/ }));
    expect(await screen.findByTestId("map")).toHaveTextContent("Start and end: Porto");
    expect(markerSpy.mock.calls.at(-1)![0].some((m: { home?: boolean }) => m.home)).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    const trips = (await db.outbox.toArray()).filter((e) => e.table === "trips");
    expect(trips[0].data).toMatchObject({ destination_place_id: "p-lis", origin_place_id: "p-porto" });
    expect((await readTrip(db, onCreated.mock.calls[0][0])).trip?.origin?.name).toBe("Porto");
  });

  it("creates without an origin by default", async () => {
    const { user, onCreated } = setup();
    await user.click(screen.getByRole("button", { name: "Create trip" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const trips = (await db.outbox.toArray()).filter((e) => e.table === "trips");
    expect(trips[0].data).not.toHaveProperty("origin_place_id");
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

  describe("several cities", () => {
    async function pickFirstCity(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole("radio", { name: "City trip" }));
      await user.type(screen.getByRole("searchbox", { name: "Where to?" }), "Lis");
      await user.click(await screen.findByRole("button", { name: /Lisbon/ }));
    }
    async function addCity(user: ReturnType<typeof userEvent.setup>, query: string, name: RegExp) {
      await user.click(screen.getByRole("button", { name: "Add another city" }));
      await user.type(screen.getByRole("searchbox", { name: "Add another city" }), query);
      await user.click(await screen.findByRole("button", { name: name }));
    }

    it("offers Add another city only for city trips with a picked city", async () => {
      const { user } = setup();
      expect(screen.queryByRole("button", { name: "Add another city" })).not.toBeInTheDocument();
      await user.type(screen.getByRole("searchbox", { name: "Where to?" }), "Lis");
      await user.click(await screen.findByRole("button", { name: /Lisbon/ }));
      expect(screen.queryByRole("button", { name: "Add another city" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("radio", { name: "City trip" }));
      expect(screen.getByRole("button", { name: "Add another city" })).toBeInTheDocument();
    });

    it("creates one stay per city in order with its nights and the matching days", async () => {
      const { user, onCreated } = setup();
      await pickFirstCity(user);
      await addCity(user, "Por", /Porto/);
      await addCity(user, "Far", /Faro/);
      await user.click(screen.getByRole("button", { name: "More nights in Porto" }));
      await user.click(screen.getByRole("button", { name: "More nights in Porto" }));
      await user.type(screen.getByLabelText("From"), "2027-06-01");
      expect(screen.queryByLabelText("To")).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Create trip" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const outbox = await db.outbox.toArray();
      const tripEntry = outbox.find((e) => e.table === "trips")!;
      expect(tripEntry.data).toMatchObject({
        title: "Lisbon, Porto & Faro",
        travel_style: "city_trip",
        destination_place_id: "p-lis",
        start_date: "2027-06-01",
      });
      const stays = outbox.filter((e) => e.table === "stays").sort((a, b) => Number(a.data.position) - Number(b.data.position));
      expect(stays.map((s) => [s.data.place_id, s.data.nights])).toEqual([
        ["p-lis", 1],
        ["p-porto", 3],
        ["p-far", 1],
      ]);
      expect(outbox.filter((e) => e.table === "days")).toHaveLength(5);
      expect(tripEntry.data.end_date).toBe("2027-06-05");
    });

    it("keeps the search bbox on the destination and on every stay place", async () => {
      const { user, onCreated } = setup();
      await pickFirstCity(user);
      await addCity(user, "Por", /Porto/);
      await addCity(user, "Far", /Faro/);
      await user.click(screen.getByRole("button", { name: "Create trip" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const tripId = onCreated.mock.calls[0][0] as string;
      expect((await readTrip(db, tripId)).trip!.destination!.bbox).toEqual(lisbon.bbox);
      expect((await readStays(db, tripId)).map((s) => s.place.bbox)).toEqual([lisbon.bbox, porto.bbox, faro.bbox]);
    });

    it("keeps a default title within 200 characters for many long city names", async () => {
      const { user, onCreated } = setup();
      await pickFirstCity(user);
      for (const n of [1, 2, 3, 4, 5]) await addCity(user, `Zz${n}`, new RegExp(`Y+Zz${n}`));
      await user.click(screen.getByRole("button", { name: "Create trip" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const title = (await db.outbox.toArray()).find((e) => e.table === "trips")!.data.title as string;
      expect(title.length).toBeLessThanOrEqual(200);
    });

    it("names a two-city trip A & B and keeps the first city as the destination offline", async () => {
      const { user, onCreated } = setup();
      await pickFirstCity(user);
      await addCity(user, "Por", /Porto/);
      await user.click(screen.getByRole("button", { name: "Create trip" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect((await db.outbox.toArray()).find((e) => e.table === "trips")!.data).toMatchObject({
        title: "Lisbon & Porto",
        destination_place_id: "p-lis",
      });
    });

    it("drops the extra cities when the first city is changed", async () => {
      const { user } = setup();
      await pickFirstCity(user);
      await addCity(user, "Por", /Porto/);
      const search = screen.getByRole("searchbox", { name: "Where to?" });
      await user.clear(search);
      await user.type(search, "Far");
      await user.click(await screen.findByRole("button", { name: /Faro/ }));
      expect(screen.queryByRole("button", { name: "More nights in Porto" })).not.toBeInTheDocument();
      expect(screen.getByLabelText("To")).toBeInTheDocument();
    });

    it("drops the extra cities when the style leaves city trip", async () => {
      const { user } = setup();
      await pickFirstCity(user);
      await addCity(user, "Por", /Porto/);
      await user.click(screen.getByRole("radio", { name: "Road trip" }));
      await user.click(screen.getByRole("radio", { name: "City trip" }));
      expect(screen.queryByRole("button", { name: "More nights in Porto" })).not.toBeInTheDocument();
    });

    it("does not offer an already picked city again", async () => {
      const { user } = setup();
      await pickFirstCity(user);
      await user.click(screen.getByRole("button", { name: "Add another city" }));
      await user.type(screen.getByRole("searchbox", { name: "Add another city" }), "Lis");
      expect(await screen.findByText("No places found.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Lisbon/ })).not.toBeInTheDocument();
    });

    it("removes a city and refuses fewer than one night", async () => {
      const { user } = setup();
      await pickFirstCity(user);
      await addCity(user, "Por", /Porto/);
      expect(screen.getByRole("button", { name: "Fewer nights in Porto" })).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "Remove Porto" }));
      expect(screen.queryByRole("button", { name: "More nights in Porto" })).not.toBeInTheDocument();
      expect(screen.getByLabelText("To")).toBeInTheDocument();
    });

    it("offers several places with nights for backpacking, not for road trips", async () => {
      const { user } = setup();
      await pickFirstCity(user);
      expect(screen.queryByRole("button", { name: "Add another place" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("radio", { name: "Backpacking" }));
      expect(screen.getByRole("button", { name: "Add another place" })).toBeInTheDocument();
      await user.click(screen.getByRole("radio", { name: "Road trip" }));
      expect(screen.queryByRole("button", { name: "Add another place" })).not.toBeInTheDocument();
    });

    it("creates a backpacking trip with two stays, 5 days and the first place as Day 1 stop, offline through the outbox", async () => {
      const { user, onCreated } = setup();
      await pickFirstCity(user);
      await user.click(screen.getByRole("radio", { name: "Backpacking" }));
      await user.click(screen.getByRole("button", { name: "Add another place" }));
      await user.type(screen.getByRole("searchbox", { name: "Add another place" }), "Por");
      await user.click(await screen.findByRole("button", { name: /Porto/ }));
      for (let i = 0; i < 2; i++) await user.click(screen.getByRole("button", { name: "More nights in Lisbon" }));
      await user.click(screen.getByRole("button", { name: "More nights in Porto" }));
      await user.click(screen.getByRole("button", { name: "Create trip" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const outbox = await db.outbox.toArray();
      expect(outbox.find((e) => e.table === "trips")!.data).toMatchObject({
        title: "Lisbon & Porto",
        travel_style: "backpacking",
        destination_place_id: "p-lis",
      });
      expect(outbox.filter((e) => e.table === "stays").map((s) => s.data.nights).sort()).toEqual([2, 3]);
      expect(outbox.filter((e) => e.table === "days")).toHaveLength(5);
      const stopRows = outbox.filter((e) => e.table === "stops");
      expect(stopRows).toHaveLength(1);
      expect(stopRows[0].data.place_id).toBe("p-lis");
      const firstDay = outbox.filter((e) => e.table === "days").find((d) => d.data.position === 0)!;
      expect(stopRows[0].data.day_id).toBe(firstDay.id);
    });

    function searchUrls() {
      return (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String(c[0]))
        .filter((u) => u.startsWith("/api/places/search"));
    }

    it("limits both place searches to settlements for backpacking", async () => {
      const { user } = setup();
      await user.click(screen.getByRole("radio", { name: "Backpacking" }));
      await user.type(screen.getByRole("searchbox", { name: "Where to?" }), "Lis");
      await user.click(await screen.findByRole("button", { name: /Lisbon/ }));
      await user.click(screen.getByRole("button", { name: "Add another place" }));
      await user.type(screen.getByRole("searchbox", { name: "Add another place" }), "Por");
      await screen.findByRole("button", { name: /Porto/ });
      const urls = searchUrls();
      expect(urls.length).toBeGreaterThanOrEqual(2);
      expect(urls.every((u) => new URL(u, "http://x").searchParams.get("scope") === "settlement")).toBe(true);
    });

    it("sends no search scope for a road trip", async () => {
      const { user } = setup();
      await user.type(screen.getByRole("searchbox", { name: "Where to?" }), "Lis");
      await screen.findByRole("button", { name: /Lisbon/ });
      expect(searchUrls().every((u) => !new URL(u, "http://x").searchParams.has("scope"))).toBe(true);
    });
  });

  describe("start from a template", () => {
    it("hides the entry when there are no templates", async () => {
      setup();
      await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/templates", expect.anything()));
      expect(screen.queryByRole("button", { name: "Start from a template" })).not.toBeInTheDocument();
    });

    it("lists templates, creates the trip with title and start date and opens it", async () => {
      templates = [TEMPLATE];
      const { user, onClose } = setup();
      await user.click(await screen.findByRole("button", { name: "Start from a template" }));
      const picker = await screen.findByRole("dialog", { name: "Start from a template" });
      expect(within(picker).getByText("Portugal coast")).toBeInTheDocument();
      expect(within(picker).getByText("Road trip")).toBeInTheDocument();
      expect(within(picker).getByText("10 days")).toBeInTheDocument();
      await user.click(within(picker).getByRole("button", { name: /Portugal coast/ }));
      const sheet = await screen.findByRole("dialog", { name: "Start a trip from this template" });
      expect(within(sheet).getByLabelText("Trip title")).toHaveValue("Portugal coast");
      await user.type(within(sheet).getByLabelText("Start date"), "2027-05-01");
      await user.click(within(sheet).getByRole("button", { name: "Create trip" }));
      await waitFor(() => expect(navigate).toHaveBeenCalled());
      expect(templateBodies).toEqual([{ title: "Portugal coast", start_date: "2027-05-01" }]);
      // Like a direct create: the trip replaces the ?new entry and the page never calls Back (close).
      expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ params: { tripId: "new-trip" }, replace: true }));
      expect(onClose).not.toHaveBeenCalled();
    });

    it("shows cached templates offline but disables creating with the explanation", async () => {
      templates = [TEMPLATE];
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      const { user } = setup();
      await user.click(await screen.findByRole("button", { name: "Start from a template" }));
      const picker = await screen.findByRole("dialog", { name: "Start from a template" });
      expect(within(picker).getByRole("status")).toHaveTextContent(/offline/i);
      await user.click(within(picker).getByRole("button", { name: /Portugal coast/ }));
      const sheet = await screen.findByRole("dialog", { name: "Start a trip from this template" });
      expect(within(sheet).getByRole("button", { name: "Create trip" })).toBeDisabled();
      expect(within(sheet).getByText(/You are offline/)).toBeInTheDocument();
    });
  });
  describe("import a plan", () => {
    it("creates the trip like Create trip, syncs it, then hands over to the import sheet", async () => {
      syncNow.mockClear();
      const { user, onCreated } = setup();
      const dialog = screen.getByRole("dialog", { name: "Where to?" });
      await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Por");
      await user.click(await within(dialog).findByRole("button", { name: /Porto/ }));
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
      const trips = (await db.outbox.toArray()).filter((e) => e.table === "trips");
      expect(trips).toHaveLength(1);
      expect(trips[0].data).toMatchObject({ title: "Porto" });
      expect(syncNow).toHaveBeenCalled();
      expect(onCreated).toHaveBeenCalledWith(trips[0].id, { importPlan: true });
    });

    it("keeps the sheet and explains when the new trip could not be synced, and retries", async () => {
      syncNow.mockResolvedValueOnce("retry");
      const { user, onCreated } = setup();
      const dialog = screen.getByRole("dialog", { name: "Where to?" });
      await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Por");
      await user.click(await within(dialog).findByRole("button", { name: /Porto/ }));
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("could not be synced yet");
      expect(onCreated).not.toHaveBeenCalled();
      expect(within(dialog).getByRole("button", { name: "Import a plan" })).toBeEnabled();
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledWith(expect.any(String), { importPlan: true }));
    });

    it("does not write the days and first stop again when the import is retried after a failed sync", async () => {
      syncNow.mockResolvedValueOnce("retry");
      const { user, onCreated } = setup();
      const dialog = screen.getByRole("dialog", { name: "Where to?" });
      await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Por");
      await user.click(await within(dialog).findByRole("button", { name: /Porto/ }));
      await user.type(within(dialog).getByLabelText("From"), "2030-05-01");
      await user.type(within(dialog).getByLabelText("To"), "2030-05-03");
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await within(dialog).findByRole("alert");
      expect(await db.days.count()).toBe(3);
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
      expect(await db.days.count()).toBe(3);
      expect(await stops()).toHaveLength(1);
    });

    it("does not write a second stay when a city trip import is retried", async () => {
      syncNow.mockResolvedValueOnce("retry");
      const { user, onCreated } = setup();
      const dialog = screen.getByRole("dialog", { name: "Where to?" });
      await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Lis");
      await user.click(await within(dialog).findByRole("button", { name: /Lisbon/ }));
      await user.click(within(dialog).getByRole("radio", { name: "City trip" }));
      await user.type(within(dialog).getByLabelText("From"), "2030-05-01");
      await user.type(within(dialog).getByLabelText("To"), "2030-05-03");
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await within(dialog).findByRole("alert");
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
      expect(await db.days.count()).toBe(3);
      expect(await db.stays.count()).toBe(1);
    });

    it("opens the trip without writing again when Create trip follows a failed import sync", async () => {
      syncNow.mockResolvedValueOnce("retry");
      const { user, onCreated } = setup();
      const dialog = screen.getByRole("dialog", { name: "Where to?" });
      await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Por");
      await user.click(await within(dialog).findByRole("button", { name: /Porto/ }));
      await user.type(within(dialog).getByLabelText("From"), "2030-05-01");
      await user.type(within(dialog).getByLabelText("To"), "2030-05-03");
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await within(dialog).findByRole("alert");
      await user.click(within(dialog).getByRole("button", { name: "Create trip" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
      expect(await db.days.count()).toBe(3);
      expect(await stops()).toHaveLength(1);
    });

    it("locks the form and the template picker after a failed import sync but keeps retry and cancel usable", async () => {
      templates = [TEMPLATE];
      syncNow.mockResolvedValueOnce("retry");
      const { user } = setup();
      const dialog = screen.getByRole("dialog", { name: "Where to?" });
      await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Por");
      await user.click(await within(dialog).findByRole("button", { name: /Porto/ }));
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await within(dialog).findByRole("alert");
      expect(within(dialog).getByRole("searchbox", { name: "Where to?" })).toBeDisabled();
      expect(within(dialog).getByLabelText("From")).toBeDisabled();
      expect(within(dialog).getByRole("radio", { name: "City trip" })).toBeDisabled();
      expect(await within(dialog).findByRole("button", { name: "Start from a template" })).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: "Import a plan" })).toBeEnabled();
      expect(within(dialog).getByRole("button", { name: "Create trip" })).toBeEnabled();
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeEnabled();
    });

    it("is disabled while the trip is being created", async () => {
      let release: (v: string) => void = () => undefined;
      syncNow.mockImplementationOnce(() => new Promise<string>((r) => (release = r)));
      const { user } = setup();
      const dialog = screen.getByRole("dialog", { name: "Where to?" });
      await user.type(within(dialog).getByRole("searchbox", { name: "Where to?" }), "Por");
      await user.click(await within(dialog).findByRole("button", { name: /Porto/ }));
      await user.click(within(dialog).getByRole("button", { name: "Import a plan" }));
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Import a plan" })).toBeDisabled());
      release("ok");
    });

    it("is disabled offline and says why", async () => {
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      setup();
      expect(screen.getByRole("button", { name: "Import a plan" })).toBeDisabled();
      expect(screen.getByText("Importing a plan needs a connection.")).toBeInTheDocument();
    });
  });
});
