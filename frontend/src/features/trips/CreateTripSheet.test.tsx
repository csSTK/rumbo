import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { meQuery, type CurrentUser } from "../auth/api";
import { CreateTripSheet } from "./CreateTripSheet";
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
