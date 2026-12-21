import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { renderWithI18n } from "../../../test/renderWithI18n";
import { authConfigQuery } from "../../auth/api";
import type { Leg, Stop } from "../api";
import { type CachedTransitPlan, type TransitPlan, readTransitTime, transitConfigMetaKey, transitMetaKey, writeTransitTime } from "../transit/api";
import { LegConnector, TransitLinkRow } from "./LegConnector";

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await db.clearAll();
});

const SOURCES = "https://transitous.example/sources";
const place = (id: string, name: string, lng: number, lat: number) => ({
  id, name, longitude: lng, latitude: lat, country_code: "JP", timezone: "Asia/Tokyo",
});
const stop = (id: string, name: string, lng: number, lat: number): Stop => ({
  id, day_id: "d1", position: 0, place_id: `p-${id}`, place: place(`p-${id}`, name, lng, lat),
  kind: "sight", planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null,
  source: "manual", version: 1,
});
const from = stop("a", "Asakusa", 139.8, 35.71);
const to = stop("b", "Shibuya", 139.7, 35.66);
const leg: Leg = {
  from_stop_id: "a", to_stop_id: "b", status: "computed", mode: "walk", distance_m: 900, duration_s: 600,
  geometry: null, toll_countries: [],
} as unknown as Leg;

const okPlan: TransitPlan = {
  status: "ok",
  departure: "2026-11-25T09:05:00+09:00",
  arrival: "2026-11-25T09:50:00+09:00",
  duration_s: 2700,
  transfers: 1,
  sources_url: SOURCES,
  parts: [
    { mode: "walk", from_name: "Asakusa", to_name: "Asakusa Station", departure: "2026-11-25T09:05:00+09:00", arrival: "2026-11-25T09:10:00+09:00", duration_s: 300, distance_m: 400 },
    { mode: "transit", from_name: "Asakusa Station", to_name: "Ueno", departure: "2026-11-25T09:12:00+09:00", arrival: "2026-11-25T09:25:00+09:00", duration_s: 780, line_short_name: "G", line_name: "Ginza Line", transit_mode: "subway", headsign: "Shibuya" },
    { mode: "transit", from_name: "Ueno", to_name: "Shibuya Station", departure: "2026-11-25T09:30:00+09:00", arrival: "2026-11-25T09:48:00+09:00", duration_s: 1080, line_short_name: "JY", line_name: null, transit_mode: "rail", headsign: "Osaki" },
    { mode: "walk", from_name: "Shibuya Station", to_name: "Shibuya", departure: "2026-11-25T09:48:00+09:00", arrival: "2026-11-25T09:50:00+09:00", duration_s: 120, distance_m: null },
  ],
};

interface Opts {
  available?: boolean;
  date?: string | null;
  language?: "en" | "de";
  /** The auth config request fails with a network error (cold start offline). */
  configFails?: boolean;
  leg?: Leg;
  respond?: (url: URL) => Response | Promise<Response>;
}

async function setup(opts: Opts = {}) {
  const urls: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = new URL(input, "http://localhost");
      urls.push(url);
      if (url.pathname === "/api/auth/config") throw new TypeError("offline");
      return (opts.respond ?? (() => Response.json(okPlan)))(url);
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (!opts.configFails) {
    client.setQueryData(authConfigQuery.queryKey, {
      dev_login: false,
      transit_plans: opts.available ?? true,
      transit_sources_url: SOURCES,
    });
  }
  const ui = (
    <QueryClientProvider client={client}>
      <ul>
        <LegConnector
          tripId="t1"
          from={from}
          to={to}
          leg={opts.leg ?? leg}
          date={opts.date === undefined ? "2026-11-25" : opts.date}
          zone="Asia/Tokyo"
        />
      </ul>
    </QueryClientProvider>
  );
  const view = await renderWithI18n(ui, { language: opts.language });
  return { urls, user: userEvent.setup(), view, ui };
}

/** Opens the plan control and presses Load plan (plans load on demand only). */
async function openAndLoad(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /^(?:Transit plan to Shibuya|ÖPNV-Verbindung nach Shibuya)$/ }));
  const load = screen.getByRole("button", { name: /^(?:Load plan|Verbindung laden)$/ });
  await waitFor(() => expect(load).toBeEnabled());
  await user.click(load);
}

const planUrls = (urls: URL[]) => urls.filter((u) => u.pathname.endsWith("/transit"));
const err = (status: number, code: string) => () => Response.json({ code, message: "x" }, { status });

describe("LegConnector transfer row", () => {
  const transferLeg = { ...leg, status: "not_applicable", mode: null, distance_m: null, duration_s: null } as unknown as Leg;

  it("shows a transfer with the Take transit link instead of a walking time", async () => {
    await setup({ leg: transferLeg });
    expect(screen.getByText("Transfer")).toBeInTheDocument();
    expect(screen.queryByText(/Walk|Walking time unknown/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Take transit to Shibuya (opens in a new tab)" })).toBeInTheDocument();
  });

  it("announces the new tab in every language", async () => {
    for (const [language, name] of [
      ["de", "Mit ÖPNV fahren nach Shibuya (öffnet in neuem Tab)"],
      ["es", "Ir en transporte público a Shibuya (se abre en una pestaña nueva)"],
      ["fr", "Aller à Shibuya en transports en commun (s’ouvre dans un nouvel onglet)"],
    ] as const) {
      const { view } = await setup({ leg: transferLeg, language: language as "en" | "de" });
      expect(screen.getByRole("link", { name })).toBeInTheDocument();
      view.unmount();
    }
  });

  it("adds Rome2rio, Omio and FlixBus links with the stop names and the day's date, and no second Google Maps link", async () => {
    await setup({ leg: transferLeg });
    const links = screen.getByRole("group", { name: "Cheap transport from Asakusa to Shibuya" });
    expect(within(links).getAllByRole("link").map((l) => l.textContent?.replace(/\(opens in a new tab\)/, "").trim())).toEqual(["Rome2rio", "Omio", "FlixBus"]);
    expect(within(links).getByRole("link", { name: /Omio/ }).getAttribute("href")).toContain("departure=Asakusa&arrival=Shibuya&departure_date=2026-11-25");
    expect(within(links).getByRole("link", { name: /FlixBus/ })).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getAllByRole("link", { name: /Google Maps|Take transit/ })).toHaveLength(1);
  });

  it("words the transfer links in German", async () => {
    await setup({ leg: transferLeg, language: "de" });
    expect(screen.getByRole("group", { name: "Günstiger Transport von Asakusa nach Shibuya" })).toBeInTheDocument();
  });

  it("shows no cheap transport links for a walking leg", async () => {
    await setup();
    expect(screen.queryByRole("link", { name: /Omio/ })).not.toBeInTheDocument();
  });

  it("still shows the walking time for a computed leg", async () => {
    await setup();
    expect(screen.getByText(/Walk 10/)).toBeInTheDocument();
    expect(screen.queryByText("Transfer")).not.toBeInTheDocument();
  });
});

describe("LegConnector transit plan", () => {
  it("hides the plan control when the server has no transit plans", async () => {
    await setup({ available: false });
    expect(screen.queryByRole("button", { name: "Transit plan to Shibuya" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Take transit/ })).toBeInTheDocument();
  });

  it("hides the plan control when the day has no date", async () => {
    await setup({ date: null });
    expect(screen.queryByRole("button", { name: "Transit plan to Shibuya" })).not.toBeInTheDocument();
  });

  it("loads the plan for the day's date at 09:00 local time at the start stop", async () => {
    const { urls, user } = await setup();
    await openAndLoad(user);
    expect(await screen.findByText(/Transit data: Transitous/)).toBeInTheDocument();
    const [url] = planUrls(urls);
    expect(url.pathname).toBe("/api/trips/t1/transit");
    expect(url.searchParams.get("from_stop")).toBe("a");
    expect(url.searchParams.get("to_stop")).toBe("b");
    expect(url.searchParams.get("at")).toBe("2026-11-25T09:00:00+09:00");
    const input = screen.getByLabelText(/Departure time.*Asakusa/);
    expect(input).toHaveValue("09:00");
  });

  it("opening the panel does not call the API", async () => {
    const { urls, user } = await setup();
    await user.click(screen.getByRole("button", { name: "Transit plan to Shibuya" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load plan" })).toBeEnabled());
    await new Promise((r) => setTimeout(r, 50));
    expect(planUrls(urls)).toHaveLength(0);
  });

  it("changing the time only remembers it; Load plan sends the new time", async () => {
    const { urls, user, view, ui } = await setup();
    await openAndLoad(user);
    await screen.findByText(/Transit data: Transitous/);
    const input = screen.getByLabelText(/Departure time/);
    await user.clear(input);
    await user.type(input, "1030");
    await waitFor(async () => expect(await readTransitTime("t1", "a", "b")).toBe("10:30"));
    expect(planUrls(urls)).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Load plan" }));
    await waitFor(() => expect(planUrls(urls)).toHaveLength(2));
    expect(planUrls(urls)[1].searchParams.get("at")).toBe("2026-11-25T10:30:00+09:00");
    view.unmount();
    await renderWithI18n(ui);
    await user.click(screen.getByRole("button", { name: "Transit plan to Shibuya" }));
    await waitFor(() => expect(screen.getByLabelText(/Departure time/)).toHaveValue("10:30"));
  });

  it("uses the remembered time on first open", async () => {
    await writeTransitTime("t1", "a", "b", "14:15");
    const { urls, user } = await setup();
    await openAndLoad(user);
    await screen.findByText(/Transit data: Transitous/);
    expect(planUrls(urls)).toHaveLength(1);
    expect(planUrls(urls)[0].searchParams.get("at")).toBe("2026-11-25T14:15:00+09:00");
  });

  it("shows summary, transfers, parts, lines and times in the start place's zone", async () => {
    const { user } = await setup();
    await openAndLoad(user);
    const summary = await screen.findByTestId("transit-summary");
    expect(summary).toHaveTextContent(/09:05/);
    expect(summary).toHaveTextContent(/09:50/);
    expect(summary).toHaveTextContent("45 min");
    expect(summary).toHaveTextContent("1 transfer");
    const parts = screen.getAllByTestId("transit-part");
    expect(parts).toHaveLength(4);
    expect(parts[0]).toHaveTextContent("Walk 5 min");
    expect(parts[0]).toHaveTextContent("400 m");
    expect(parts[1]).toHaveTextContent("Subway");
    expect(parts[1]).toHaveTextContent("G");
    expect(parts[1]).toHaveTextContent("Ginza Line");
    expect(parts[1]).toHaveTextContent("Shibuya");
    expect(parts[1]).toHaveTextContent("Asakusa Station");
    expect(parts[1]).toHaveTextContent("Ueno");
    expect(parts[1]).toHaveTextContent(/09:12/);
    expect(parts[2]).toHaveTextContent("Train");
    expect(parts[2]).toHaveTextContent("JY");
    expect(parts[3]).toHaveTextContent("Walk 2 min");
  });

  it("says no transfers", async () => {
    const { user } = await setup({ respond: () => Response.json({ ...okPlan, transfers: 0 }) });
    await openAndLoad(user);
    expect(await screen.findByTestId("transit-summary")).toHaveTextContent("No transfers");
  });

  it("links the data source and OpenStreetMap under a plan", async () => {
    const { user } = await setup();
    await openAndLoad(user);
    const source = await screen.findByRole("link", { name: "Transit data: Transitous (opens in a new tab)" });
    expect(source).toHaveAttribute("href", SOURCES);
    expect(source).toHaveAttribute("rel", "noopener noreferrer");
    const osm = screen.getByRole("link", { name: "© OpenStreetMap contributors (opens in a new tab)" });
    expect(osm).toHaveAttribute("href", "https://www.openstreetmap.org/copyright");
  });

  it("says no connection found and keeps the take-transit link", async () => {
    const { user } = await setup({ respond: () => Response.json({ status: "no_plan", sources_url: SOURCES }) });
    await openAndLoad(user);
    expect(await screen.findByText("No connection found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Take transit to Shibuya/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Transit data: Transitous (opens in a new tab)" })).toBeInTheDocument();
  });

  it.each([
    [429, "rate_limited", "Try again in a minute"],
    [429, "transit_daily_limit", "daily limit"],
    [503, "transit_not_configured", "not available right now"],
    [502, "transit_unavailable", "Couldn't load the plan"],
    [422, "validation_error", "Couldn't load the plan"],
  ])("maps a %i %s to a translated text and keeps the picker usable", async (status, code, text) => {
    const { urls, user } = await setup({ respond: err(status, code) });
    await openAndLoad(user);
    expect(await screen.findByRole("alert")).toHaveTextContent(new RegExp(text, "i"));
    expect(screen.getByLabelText(/Departure time/)).toBeEnabled();
    const before = planUrls(urls).length;
    await user.click(screen.getByRole("button", { name: "Load plan" }));
    await waitFor(() => expect(planUrls(urls).length).toBe(before + 1));
  });

  it("shows an offline hint when the network fails and nothing is stored", async () => {
    const { user } = await setup({
      respond: () => {
        throw new TypeError("offline");
      },
    });
    await openAndLoad(user);
    expect(await screen.findByRole("alert")).toHaveTextContent("No connection and no saved plan");
  });

  it("offline: shows the stored plan with its own time and outdated hint, load disabled", async () => {
    const stored: CachedTransitPlan = { ...okPlan, at: "2026-11-25T18:20:00+09:00", fetchedAt: "2026-11-24T10:00:00Z" };
    await db.setMeta(transitMetaKey("t1", "a", "b"), stored);
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    const { user } = await setup({
      respond: () => {
        throw new TypeError("offline");
      },
    });
    await user.click(screen.getByRole("button", { name: "Transit plan to Shibuya" }));
    const saved = await screen.findByTestId("transit-saved");
    expect(saved).toHaveTextContent("Saved plan, may be outdated");
    expect(saved).toHaveTextContent(/6:20|18:20/);
    expect(screen.getByRole("link", { name: "Transit data: Transitous (opens in a new tab)" })).toHaveAttribute("href", SOURCES);
    expect(screen.getByRole("link", { name: "© OpenStreetMap contributors (opens in a new tab)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load plan" })).toBeDisabled();
    expect(screen.getByText("Needs a connection")).toBeInTheDocument();
    expect(within(screen.getByTestId("leg-connector")).getAllByTestId("transit-part")).toHaveLength(4);
  });

  it("cold start with the auth config failing: the plan control and the stored plan are still there", async () => {
    await db.setMeta(transitConfigMetaKey, { transit_plans: true, transit_sources_url: SOURCES });
    const stored: CachedTransitPlan = { ...okPlan, at: "2026-11-25T18:20:00+09:00", fetchedAt: "2026-11-24T10:00:00Z" };
    await db.setMeta(transitMetaKey("t1", "a", "b"), stored);
    const { urls, user } = await setup({ configFails: true });
    await user.click(await screen.findByRole("button", { name: "Transit plan to Shibuya" }));
    expect(await screen.findByTestId("transit-saved")).toHaveTextContent("Saved plan, may be outdated");
    expect(screen.getByRole("link", { name: "Transit data: Transitous (opens in a new tab)" })).toHaveAttribute("href", SOURCES);
    expect(screen.getByRole("link", { name: "© OpenStreetMap contributors (opens in a new tab)" })).toBeInTheDocument();
    expect(planUrls(urls)).toHaveLength(0);
  });

  it("stays hidden when the auth config fails and no config was ever stored", async () => {
    await setup({ configFails: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Transit plan to Shibuya" })).not.toBeInTheDocument();
  });

  it("remembers the loaded config for the next cold start", async () => {
    await setup();
    await waitFor(async () =>
      expect(await db.getMeta(transitConfigMetaKey)).toEqual({ transit_plans: true, transit_sources_url: SOURCES }),
    );
  });

  it("renders in German", async () => {
    const { user } = await setup({ language: "de" });
    await openAndLoad(user);
    const summary = await screen.findByTestId("transit-summary");
    expect(summary).toHaveTextContent("1 Umstieg");
    expect(screen.getByLabelText(/Abfahrt.*Asakusa/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "ÖPNV-Daten: Transitous (öffnet in neuem Tab)" })).toBeInTheDocument();
    expect(screen.getAllByTestId("transit-part")[0]).toHaveTextContent("5 Min. zu Fuß");
    expect(screen.getAllByTestId("transit-part")[1]).toHaveTextContent("U-Bahn");
  });
});

describe("TransitLinkRow", () => {
  it("renders the connector markup with only the transit link, the same one LegConnector uses", async () => {
    await renderWithI18n(
      <ul>
        <TransitLinkRow url="https://maps.example/dir" place="Shibuya" />
      </ul>,
    );
    const row = screen.getByTestId("leg-connector");
    expect(row).toHaveClass("leg-connector");
    const link = within(row).getByRole("link", { name: /Take transit to Shibuya/ });
    expect(link).toHaveAttribute("href", "https://maps.example/dir");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveClass("leg-connector__transit");
    expect(row.querySelector(".leg-connector__walk")).toBeNull();
  });
});
