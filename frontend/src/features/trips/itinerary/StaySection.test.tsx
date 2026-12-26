import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Day, Lodging, Stay } from "../api";
import { StaySection } from "./StaySection";

const place = (name: string) => ({ id: `p-${name}`, name, longitude: 0, latitude: 0, country_code: "PT" });
const day = (id: string) => ({ id, trip_id: "t", position: 0, title: null, stay_id: "A", stops: [] }) as unknown as Day;
const stay = { id: "A", nights: 2, place: place("Lisbon"), days: [day("d1"), day("d2")] } as unknown as Stay;
const lodging = (id: string, name: string) => ({ id, place: place(name), days: [day("d1")] }) as unknown as Lodging;

function renderStay(props: Partial<React.ComponentProps<typeof StaySection>> = {}) {
  const onToggle = vi.fn();
  render(
    <StaySection
      stay={stay} number={1} days={[day("d1"), day("d2")]} startDate="2026-12-01" isFirst isLast canEdit city
      lodgings={[lodging("L1", "Hotel Alfama"), lodging("L2", "Casa Baixa")]}
      onFewer={vi.fn()} onMore={vi.fn()} onMove={vi.fn()} onDelete={vi.fn()} onRemoveLodging={vi.fn()} onLodging={vi.fn()}
      {...props}
    >
      <li>row</li>
    </StaySection>,
  );
  return { onToggle };
}

describe("StaySection as a collapsible card", () => {
  it("shows number, place, nights, dates, lodging names and the problem counts on the folded card, and no body", () => {
    renderStay({ fold: { open: false, onToggle: vi.fn(), openNights: 1, issues: 3 } });
    const button = screen.getByRole("button", { name: /^Lisbon/ });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveTextContent("2 nights");
    expect(button).toHaveTextContent("Dec 1 – Dec 2, 2026");
    expect(button).toHaveTextContent("Hotel Alfama, Casa Baixa");
    expect(button).toHaveTextContent("1 night without a place to sleep");
    expect(button).toHaveTextContent("3 warnings");
    expect(screen.queryByText("row")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /More nights/ })).not.toBeInTheDocument();
  });

  it("shows no problem text when there is none and calls onToggle on tap", async () => {
    const onToggle = vi.fn();
    renderStay({ fold: { open: false, onToggle, openNights: 0, issues: 0 } });
    const button = screen.getByRole("button", { name: /^Lisbon/ });
    expect(button).not.toHaveTextContent(/sleep|warning/);
    await userEvent.click(button);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("shows rows and the edit controls when open, keeping the header as the toggle", () => {
    renderStay({ fold: { open: true, onToggle: vi.fn(), openNights: 0, issues: 0 } });
    expect(screen.getByRole("button", { name: /^Lisbon/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("row")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More nights in Lisbon" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add hotel" })).toBeInTheDocument();
  });

  it("without fold it renders as before: plain heading, controls, rows", () => {
    renderStay();
    expect(screen.getByRole("heading", { name: "Lisbon" })).toBeInTheDocument();
    expect(screen.getByText("row")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Lisbon/ })).not.toBeInTheDocument();
  });
});
