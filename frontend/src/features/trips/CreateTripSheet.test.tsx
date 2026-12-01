import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { meQuery, type CurrentUser } from "../auth/api";
import { CreateTripSheet } from "./CreateTripSheet";
import { db } from "../../shared/offline/db";
import { i18n } from "../../shared/i18n";
import type { Trip } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const me: CurrentUser = {
  id: "u1",
  email: "a@b.c",
  display_name: "Ada",
  home_currency: "USD",
  locale: "en",
  theme: "system",
};

const trip = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Algarve loop",
  start_date: "2027-05-01",
  end_date: "2027-05-08",
  travel_style: "road_trip",
  vehicle_profile: "camper",
  daily_budget_minor: 6000,
  daily_budget_currency: "CHF",
  version: 1,
} as unknown as Trip;

const noBudgetTrip = {
  ...trip,
  daily_budget_minor: null,
  daily_budget_currency: null,
} as unknown as Trip;

/** The user query is never fetched in these tests; the cache is seeded or filled by hand. */
function renderSheet(options: { user?: CurrentUser; edit?: Trip } = {}) {
  const edit = options.edit ?? noBudgetTrip;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (options.user) client.setQueryData(meQuery.queryKey, options.user);
  // A user request that stays pending: the sheet must work before the user has loaded.
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  render(
    <QueryClientProvider client={client}>
      <CreateTripSheet onClose={vi.fn()} trip={edit} />
    </QueryClientProvider>,
  );
  return client;
}

function currencyInput() {
  return screen.getByLabelText("Currency") as HTMLInputElement;
}

describe("CreateTripSheet currency", () => {
  it("defaults the currency to the user's home currency when the trip has no budget", () => {
    renderSheet({ user: me });
    expect(currencyInput()).toHaveValue("USD");
  });

  it("falls back to EUR while the user is not loaded yet", () => {
    renderSheet();
    expect(currencyInput()).toHaveValue("EUR");
  });

  it("switches to the home currency once the user arrives", async () => {
    const client = renderSheet();
    expect(currencyInput()).toHaveValue("EUR");
    client.setQueryData(meQuery.queryKey, me);
    expect(await screen.findByDisplayValue("USD")).toBe(currencyInput());
  });

  it("keeps a currency the user already typed when the user arrives", async () => {
    const user = userEvent.setup();
    const client = renderSheet();
    await user.clear(currencyInput());
    await user.type(currencyInput(), "GBP");
    client.setQueryData(meQuery.queryKey, me);
    // Let the cache update reach the sheet before asserting it did not overwrite the typed value.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(currencyInput()).toHaveValue("GBP");
  });

  it("keeps the trip's own currency when editing a trip", () => {
    renderSheet({ user: me, edit: trip });
    expect(currencyInput()).toHaveValue("CHF");
  });
});

describe("CreateTripSheet dialog", () => {
  it("is the shared sheet: named dialog, title focused, Escape closes", async () => {
    const onClose = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    render(
      <QueryClientProvider client={client}>
        <CreateTripSheet onClose={onClose} trip={noBudgetTrip} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("dialog", { name: "Edit trip" })).toBeInTheDocument();
    expect(screen.getByLabelText("Title")).toHaveFocus();
    expect(screen.getByTestId("sheet-grabber")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
  });
});

describe("CreateTripSheet vehicle field", () => {
  it("shows the vehicle for road trips and hides it for city trips", async () => {
    renderSheet({ edit: trip });
    expect(screen.getByLabelText("Vehicle")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "City trip" }));
    expect(screen.queryByLabelText("Vehicle")).not.toBeInTheDocument();
  });
});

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
const lisbonBrief = { id: "p-lisbon", name: "Lisbon", longitude: -9.14, latitude: 38.72, duration_minutes: null, notes: null, source: "manual" };

describe("CreateTripSheet destination", () => {
  async function renderEditable(destination: typeof lisbonBrief | null, placeId: string | null = destination?.id ?? null) {
    await db.clearAll();
    await db.trips.put({ id: trip.id, version: 1, title: "Algarve loop", start_date: null, end_date: null, travel_style: "city_trip", deleted_at: null, destination_place_id: placeId });
    await db.memberships.put({ trip_id: trip.id, role: "owner" });
    const edit = { ...noBudgetTrip, travel_style: "city_trip", destination_place_id: placeId, destination } as unknown as Trip;
    const onClose = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.startsWith("/api/places/search") ? Response.json([porto]) : Response.json({}, { status: 404 }),
        ),
      ),
    );
    render(
      <QueryClientProvider client={client}>
        <CreateTripSheet onClose={onClose} trip={edit} />
      </QueryClientProvider>,
    );
    return { onClose, user: userEvent.setup() };
  }

  it("shows the current destination and changes it through place search", async () => {
    const { user, onClose } = await renderEditable(lisbonBrief);
    const field = screen.getByRole("searchbox", { name: "Destination" });
    expect(field).toHaveValue("Lisbon");
    await user.clear(field);
    await user.type(field, "Por");
    await user.click(await screen.findByRole("button", { name: /Porto/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect((await db.outbox.get(`trips:${trip.id}`))?.data).toMatchObject({ destination_place_id: "p-porto" });
    expect(await db.places.get("p-porto")).toBeTruthy();
  });

  it("clears the destination", async () => {
    const { user, onClose } = await renderEditable(lisbonBrief);
    await user.click(screen.getByRole("button", { name: "Clear destination" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect((await db.outbox.get(`trips:${trip.id}`))?.data).toMatchObject({ destination_place_id: null });
  });

  it("asks to pick a result when text was typed but no place chosen", async () => {
    const { user, onClose } = await renderEditable(null);
    await user.type(screen.getByRole("searchbox", { name: "Destination" }), "Po");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/pick a place/i);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("offline: search is disabled with the connection hint, clearing still works", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await renderEditable(lisbonBrief);
    expect(screen.getByRole("searchbox", { name: "Destination" })).toBeDisabled();
    expect(screen.getByText("Place search needs a connection.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear destination" })).toBeEnabled();
  });

  it("does not clear a destination that is not cached locally when only the title changes", async () => {
    const { user, onClose } = await renderEditable(null, "p-lisbon");
    const title = screen.getByLabelText("Title");
    await user.clear(title);
    await user.type(title, "Renamed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const data = (await db.outbox.get(`trips:${trip.id}`))?.data;
    expect(data).toMatchObject({ title: "Renamed" });
    expect(data).not.toHaveProperty("destination_place_id");
  });
});

describe("CreateTripSheet origin", () => {
  const hamburgBrief = { id: "p-ham", name: "Hamburg", longitude: 10, latitude: 53.55, country_code: "DE", timezone: null };
  async function renderOrigin(origin: typeof hamburgBrief | null) {
    await db.clearAll();
    await db.trips.put({ id: trip.id, version: 1, title: "Algarve loop", start_date: null, end_date: null, travel_style: "road_trip", deleted_at: null, origin_place_id: origin?.id ?? null });
    await db.memberships.put({ trip_id: trip.id, role: "owner" });
    const edit = { ...noBudgetTrip, origin_place_id: origin?.id ?? null, origin } as unknown as Trip;
    const onClose = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(url.startsWith("/api/places/search") ? Response.json([porto]) : Response.json({}, { status: 404 })),
      ),
    );
    render(
      <QueryClientProvider client={client}>
        <CreateTripSheet onClose={onClose} trip={edit} />
      </QueryClientProvider>,
    );
    return { onClose, user: userEvent.setup() };
  }

  it("shows the current origin, changes it through place search and caches the place", async () => {
    const { user, onClose } = await renderOrigin(hamburgBrief);
    const field = screen.getByRole("searchbox", { name: "Start and end" });
    expect(field).toHaveValue("Hamburg");
    await user.clear(field);
    await user.type(field, "Por");
    await user.click(await screen.findByRole("button", { name: /Porto/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect((await db.outbox.get(`trips:${trip.id}`))?.data).toMatchObject({ origin_place_id: "p-porto" });
    expect(await db.places.get("p-porto")).toBeTruthy();
  });

  it("clears the origin, also offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { user, onClose } = await renderOrigin(hamburgBrief);
    expect(screen.getByRole("searchbox", { name: "Start and end" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Clear start and end" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect((await db.outbox.get(`trips:${trip.id}`))?.data).toMatchObject({ origin_place_id: null });
  });

  it("asks to pick a result when text was typed but no origin chosen", async () => {
    const { user, onClose } = await renderOrigin(null);
    await user.type(screen.getByRole("searchbox", { name: "Start and end" }), "Po");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/start and end/i);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves the origin out of the change when only the title changes", async () => {
    const { user, onClose } = await renderOrigin(null);
    const title = screen.getByLabelText("Title");
    await user.clear(title);
    await user.type(title, "Renamed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect((await db.outbox.get(`trips:${trip.id}`))?.data).not.toHaveProperty("origin_place_id");
  });
});

describe("CreateTripSheet date hint", () => {
  it("hints when the range is longer than 60 days and not for a short one", async () => {
    renderSheet({ edit: { ...noBudgetTrip, start_date: "2027-01-01", end_date: "2027-06-01" } as unknown as Trip });
    expect(screen.getByText(/first 60 days/i)).toBeInTheDocument();
    cleanup();
    renderSheet({ edit: noBudgetTrip });
    expect(screen.queryByText(/first 60 days/i)).not.toBeInTheDocument();
  });
});

describe("CreateTripSheet camper dimensions", () => {
  beforeEach(() => db.outbox.clear());
  const outbox = async () => (await db.outbox.get(`trips:${trip.id}`))?.data;

  it("shows the four fields only for a road trip with a camper", async () => {
    renderSheet({ edit: trip });
    for (const name of ["Height (m)", "Width (m)", "Length (m)", "Weight (t)"]) {
      expect(screen.getByLabelText(name)).toBeInTheDocument();
    }
    await userEvent.selectOptions(screen.getByLabelText("Vehicle"), "car");
    expect(screen.queryByLabelText("Height (m)")).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Vehicle"), "camper");
    expect(screen.getByLabelText("Height (m)")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "City trip" }));
    expect(screen.queryByLabelText("Height (m)")).not.toBeInTheDocument();
  });

  it("saves height and weight as numbers and notes the route recalculation", async () => {
    renderSheet({ edit: trip });
    expect(screen.queryByText(/recalculated|recalculates/)).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Height (m)"), "3.2");
    await userEvent.type(screen.getByLabelText("Weight (t)"), "3.5");
    expect(screen.getByText(/recalculate/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(async () =>
      expect(await outbox()).toEqual({ vehicle_height_m: 3.2, vehicle_weight_t: 3.5 }),
    );
  });

  it("accepts a decimal comma", async () => {
    renderSheet({ edit: trip });
    await userEvent.type(screen.getByLabelText("Length (m)"), "6,8");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(async () => expect(await outbox()).toEqual({ vehicle_length_m: 6.8 }));
  });

  it("shows an error and does not save a height above the range or a zero weight", async () => {
    renderSheet({ edit: trip });
    await userEvent.type(screen.getByLabelText("Height (m)"), "5");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Height must be between 1.5 and 4.5 m.");
    const height = screen.getByLabelText("Height (m)");
    expect(height).toHaveAttribute("aria-invalid", "true");
    expect(height).toHaveFocus();
    expect(height).toHaveAccessibleDescription("Height must be between 1.5 and 4.5 m.");
    await userEvent.type(height, "1");
    expect(height).not.toHaveAttribute("aria-invalid");
    await userEvent.clear(height);
    await userEvent.type(screen.getByLabelText("Weight (t)"), "0");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Weight must be between 0.5 and 40 t.");
    await userEvent.clear(screen.getByLabelText("Weight (t)"));
    await userEvent.type(screen.getByLabelText("Width (m)"), "abc");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Width must be between 1.5 and 3 m.");
    expect(await outbox()).toBeUndefined();
  });

  it("saves null when a stored value is cleared and leaves unchanged fields out", async () => {
    renderSheet({ edit: { ...trip, vehicle_height_m: 3.1, vehicle_width_m: 2.2 } as unknown as Trip });
    expect(screen.getByLabelText("Height (m)")).toHaveValue("3.1");
    await userEvent.clear(screen.getByLabelText("Height (m)"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(async () => expect(await outbox()).toEqual({ vehicle_height_m: null }));
  });

  it("works in German with a comma and German labels", async () => {
    await i18n.changeLanguage("de");
    try {
      renderSheet({ edit: { ...trip, vehicle_weight_t: 3.5 } as unknown as Trip });
      expect(screen.getByLabelText("Gewicht (t)")).toHaveValue("3,5");
      await userEvent.type(screen.getByLabelText("Höhe (m)"), "3,2");
      await userEvent.click(screen.getByRole("button", { name: "Speichern" }));
      await waitFor(async () => expect(await outbox()).toEqual({ vehicle_height_m: 3.2 }));
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});
