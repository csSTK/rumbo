import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../../../shared/i18n";
import type { Day, Leg, OriginLeg } from "../../api";
import { DayWarningsSection } from "./DayWarningsSection";

const origin: { legs: OriginLeg[] | undefined } = { legs: [] };

vi.mock("../../hooks", () => ({ useOriginLegs: () => origin.legs, useTrip: () => ({ data: undefined }) }));
vi.mock("../../../tolls/api", async (orig) => ({
  ...(await orig<typeof import("../../../tolls/api")>()),
  useTolls: () => ({ data: [{ country_code: "AT", toll_type: "vignette", info_url: "https://example.test/at" }] }),
}));
vi.mock("../../../weather/api", async (orig) => ({ ...(await orig<typeof import("../../../weather/api")>()), useDayWeather: () => undefined }));
vi.mock("../../../holidays/api", async (orig) => ({ ...(await orig<typeof import("../../../holidays/api")>()), useDayHolidayRow: () => undefined }));
vi.mock("../../../../shared/offline/useOnlineStatus", () => ({ useOnlineStatus: () => true }));

const days = [
  { id: "d1", stops: [{ id: "a" }, { id: "b" }] },
  { id: "d2", stops: [{ id: "c" }] },
] as unknown as Day[];
const legs: Leg[] = [
  { from_stop_id: "a", to_stop_id: "b", status: "computed", mode: "drive", distance_m: 10000, duration_s: 600, geometry: null, toll_countries: [] },
  { from_stop_id: "b", to_stop_id: "c", status: "computed", mode: "drive", distance_m: 10000, duration_s: 600, geometry: null, toll_countries: [] },
];

function renderSection(selected: Day | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
    <DayWarningsSection
      tripId="t1" days={days} selected={selected} legs={legs} issues={[]} dailyBudget={null} role="owner" canEdit
      walking={false} onRetryLegs={() => undefined} retryingLegs={false} action={() => null} startDate={null} onConfirmOpen={() => undefined}
    />
    </QueryClientProvider>,
  );
}

describe("DayWarningsSection origin legs", () => {
  beforeEach(() => {
    void i18n.changeLanguage("en");
    origin.legs = [
      { origin_end: "start", stop_id: "a", mode: "drive", distance_m: 300000, duration_s: 3 * 3600, geometry: null, toll_countries: ["AT"] },
    ];
  });

  it("adds the origin start leg to the first day's drive time and distance", () => {
    renderSection(days[0]);
    expect(screen.getByText("3 h 10 min")).toBeInTheDocument();
    expect(screen.getByText("310 km")).toBeInTheDocument();
  });

  it("lists the toll country only the origin leg crosses in the trip overview", () => {
    renderSection(null);
    expect(screen.getByRole("listitem", { name: /Austria/ })).toBeInTheDocument();
  });
});
