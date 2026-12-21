import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderWithI18n } from "../../../test/renderWithI18n";
import type { Leg } from "../api";
import { DriveLegRow } from "./DriveLegRow";

const drive = {
  from_stop_id: "a", to_stop_id: "b", status: "computed", mode: "driving-car", distance_m: 50000,
  duration_s: 3000, geometry: null, toll_countries: [],
} as unknown as Leg;

async function setup(leg: Partial<Leg> | undefined, language: "en" | "de" = "en", hasVehicle = true) {
  return renderWithI18n(
    <ul>
      <DriveLegRow hasVehicle={hasVehicle} leg={leg === undefined ? undefined : { ...drive, ...leg }} />
    </ul>,
    { language },
  );
}

describe("DriveLegRow", () => {
  it("shows the drive time and distance of a computed leg", async () => {
    await setup({});
    expect(screen.getByTestId("drive-leg")).toHaveTextContent("50 min");
    expect(screen.getByTestId("drive-leg")).toHaveTextContent("50 km");
  });

  it("renders nothing for an uncomputed leg without unpaved or ferry data", async () => {
    await setup({ status: "uncomputed", duration_s: null, distance_m: null });
    expect(screen.queryByTestId("drive-leg")).not.toBeInTheDocument();
  });

  it("still shows the badges of an uncomputed leg that has ferry data", async () => {
    await setup({ status: "uncomputed", duration_s: null, distance_m: null, has_ferry: true });
    expect(screen.getByTestId("drive-leg")).toHaveTextContent("Drive time unknown");
    expect(screen.getByTestId("leg-badge")).toBeInTheDocument();
  });

  it("renders nothing for a placeholder leg of a trip without a vehicle", async () => {
    await setup({ status: "not_applicable", duration_s: null, distance_m: null });
    expect(screen.queryByTestId("drive-leg")).not.toBeInTheDocument();
  });

  it("shows 'Drive time unknown' for an uncomputed leg with a ferry when the trip has a vehicle", async () => {
    await setup({ status: "uncomputed", duration_s: null, distance_m: null, has_ferry: true }, "en", true);
    expect(screen.getByTestId("drive-leg")).toHaveTextContent("Drive time unknown");
  });

  it("renders no row for an uncomputed leg when the trip has no vehicle", async () => {
    await setup({ status: "uncomputed", duration_s: null, distance_m: null, has_ferry: true, unpaved_m: 3000 }, "en", false);
    expect(screen.queryByTestId("drive-leg")).not.toBeInTheDocument();
  });

  it("renders nothing without a leg", async () => {
    await setup(undefined);
    expect(screen.queryByTestId("drive-leg")).not.toBeInTheDocument();
  });

  it("shows the unpaved distance and a ferry badge", async () => {
    await setup({ unpaved_m: 2400, has_ferry: true });
    expect(screen.getByRole("img", { name: "2.4 km unpaved road" })).toHaveTextContent("2.4 km unpaved");
    expect(screen.getByRole("img", { name: "Ferry on this leg" })).toHaveTextContent("Ferry");
  });

  it("words the badges in German", async () => {
    await setup({ unpaved_m: 2400, has_ferry: true }, "de");
    expect(screen.getByRole("img", { name: "2,4 km unbefestigte Straße" })).toHaveTextContent("2,4 km unbefestigt");
    expect(screen.getByRole("img", { name: "Fähre auf dieser Strecke" })).toHaveTextContent("Fähre");
  });

  it.each([
    ["unknown", { unpaved_m: null, has_ferry: null }],
    ["short unpaved and no ferry", { unpaved_m: 800, has_ferry: false }],
    ["exactly 1 km", { unpaved_m: 1000, has_ferry: false }],
    ["missing fields", {}],
  ])("shows no badge for %s", async (_n, extra) => {
    await setup(extra);
    expect(screen.queryByTestId("leg-badge")).not.toBeInTheDocument();
  });
});
