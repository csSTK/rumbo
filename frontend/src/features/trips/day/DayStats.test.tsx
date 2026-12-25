import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../../shared/i18n";
import { DayStats } from "./DayStats";
import type { Summary } from "./stats";

vi.mock("../../../shared/offline/useOnlineStatus", () => ({ useOnlineStatus: () => true }));

const summary: Summary = { seconds: 0, meters: 0, unknown: 1, applicable: true, count: 1, tollCountries: [] };

function renderStats(down: boolean) {
  return render(
    <DayStats scope="Day" summary={summary} budget={null} dayCount={null} canEdit retrying={false}
      onRetry={() => undefined} routingUnavailable={down} />,
  );
}

describe("DayStats routing failure", () => {
  beforeEach(() => void i18n.changeLanguage("en"));

  it("says routing is unavailable and keeps Retry when the provider failed", () => {
    renderStats(true);
    expect(screen.getByText("Routing unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Drive time unknown")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("says it in German too", async () => {
    await i18n.changeLanguage("de");
    renderStats(true);
    expect(screen.getByText("Routing nicht verfügbar")).toBeInTheDocument();
  });

  it("keeps the unknown-time text when routing did not fail", () => {
    renderStats(false);
    expect(screen.getByText("Drive time unknown")).toBeInTheDocument();
    expect(screen.queryByText("Routing unavailable")).toBeNull();
  });

});

describe("DayStats vehicle hint", () => {
  beforeEach(() => void i18n.changeLanguage("en"));
  const notApplicable: Summary = { seconds: 0, meters: 0, unknown: 0, applicable: false, count: 0, tollCountries: [] };
  const hint = "Add a vehicle for drive times";

  function renderHint(scope: "Day" | "Trip", suggestVehicle?: boolean) {
    return render(
      <DayStats scope={scope} summary={notApplicable} budget={null} dayCount={null} canEdit retrying={false}
        onRetry={() => undefined} suggestVehicle={suggestVehicle} />,
    );
  }

  it.each(["Day", "Trip"] as const)("shows no vehicle chip for a trip without the vehicle field (%s scope)", (scope) => {
    renderHint(scope, false);
    expect(screen.queryByText(hint)).toBeNull();
  });

  it.each(["Day", "Trip"] as const)("shows the vehicle chip for a road trip without a vehicle (%s scope)", (scope) => {
    renderHint(scope, true);
    expect(screen.getByText(hint)).toBeInTheDocument();
  });
});
