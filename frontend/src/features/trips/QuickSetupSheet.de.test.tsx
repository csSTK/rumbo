import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "../../test/renderWithI18n";
import { QuickSetupSheet } from "./QuickSetupSheet";
import { seedTrip, T } from "./quickSetupTestSeed";

describe("QuickSetupSheet (de)", () => {
  it("shows German texts and dates", async () => {
    await seedTrip();
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient()}>
        <QuickSetupSheet tripId={T} onClose={vi.fn()} />
      </QueryClientProvider>,
      { language: "de" },
    );
    expect(await screen.findByText("Orte & Nächte")).toBeInTheDocument();
    const lisbon = (await screen.findByText("Lisbon")).closest("li") as HTMLElement;
    expect(lisbon).toHaveTextContent(/Dez/);
    expect(screen.getByRole("button", { name: "Mehr Nächte in Lisbon" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fertig" })).toBeInTheDocument();
    expect(screen.getByText("Alle 4 Nächte sind zugeordnet")).toBeInTheDocument();
    expect(
      screen.getByText("Suche eine Stadt oder Region und trag dann für jede Nacht eine Übernachtung ein."),
    ).toBeInTheDocument();
  });
});
