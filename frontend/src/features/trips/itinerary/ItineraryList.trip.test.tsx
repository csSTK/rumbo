import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Day, Stay } from "../api";
import type { useDayEdits } from "../day/useDayEdits";
import { writePlanView } from "./planView";
import { StatefulItineraryList as ItineraryList } from "./statefulPlan";

afterEach(() => localStorage.clear());

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wrap = (ui: React.ReactElement) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
function render(ui: React.ReactElement) {
  const r = rtlRender(wrap(ui));
  return { ...r, rerender: (next: React.ReactElement) => r.rerender(wrap(next)) };
}

const place = (name: string) => ({ id: `p-${name}`, name, longitude: 0, latitude: 0, country_code: "PT" });
const day = (trip: string, id: string, position: number, stay: string | null): Day =>
  ({ id, trip_id: trip, position, title: null, notes: null, overnight_stop_id: null, stay_id: stay, version: 1, stops: [] }) as unknown as Day;
function trip(id: string, cities: string[]): { stays: Stay[]; days: Day[] } {
  const days = cities.map((c, i) => day(id, `${id}-d${i}`, i, `${id}-${c}`));
  const stays = cities.map((c, i) => ({ id: `${id}-${c}`, trip_id: id, place_id: `p-${c}`, place: place(c), position: i, nights: 1, notes: null, version: 1, days: [days[i]] })) as unknown as Stay[];
  return { stays, days };
}
const edits = { newDay: vi.fn(), stepNights: vi.fn() } as unknown as ReturnType<typeof useDayEdits>;
const list = (t: { stays: Stay[]; days: Day[] }, extra: Partial<React.ComponentProps<typeof ItineraryList>> = {}) => (
  <ItineraryList stays={t.stays} days={t.days} startDate={null} canEdit edits={edits} near={null} selectedId={null} onSelect={vi.fn()} issues={[]} {...extra} />
);

describe("ItineraryList when the trip changes", () => {
  it("reads the stored view once the trip id is known and does not carry it to another trip", () => {
    const A = trip("A", ["Lisbon", "Porto"]);
    const B = trip("B", ["Faro", "Evora"]);
    writePlanView("A", "days");
    const { rerender } = render(list({ stays: [], days: [] }));
    rerender(list(A));
    expect(screen.getByRole("button", { name: "Day by day" })).toHaveAttribute("aria-pressed", "true");
    rerender(list(B));
    expect(screen.getByRole("button", { name: "Cities" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: "Day 1" })).not.toBeInTheDocument();
  });

  it("does not carry the open city to another trip, and a one-stay trip starts unfolded", async () => {
    const A = trip("A", ["Lisbon", "Porto"]);
    const B = trip("B", ["Faro", "Evora"]);
    const C = trip("C", ["Sintra"]);
    const { rerender } = render(list(A));
    await userEvent.click(screen.getByRole("button", { name: /^Lisbon/ }));
    expect(screen.getByRole("button", { name: /^Lisbon/ })).toHaveAttribute("aria-expanded", "true");
    rerender(list(B));
    expect(screen.getByRole("button", { name: /^Faro/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /^Evora/ })).toHaveAttribute("aria-expanded", "false");
    rerender(list(C));
    expect(screen.getByRole("button", { name: /^Sintra/ })).toHaveAttribute("aria-expanded", "true");
  });
});

describe("Add day in the Cities view", () => {
  it("opens the new day under the days without a stay and keeps the open city unfolded", async () => {
    const A = trip("A", ["Lisbon", "Porto"]);
    function Harness() {
      const [days, setDays] = useState(A.days);
      const [selected, setSelected] = useState<string | null>(null);
      const e = { newDay: async () => { setDays((d) => [...d, day("A", "A-new", d.length, null)]); return "A-new"; }, stepNights: vi.fn() } as unknown as ReturnType<typeof useDayEdits>;
      return list({ stays: A.stays, days }, { edits: e, selectedId: selected, onSelect: setSelected, renderOpenDay: (d) => <p>content of {d.id}</p> });
    }
    render(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: /^Lisbon/ }));
    await userEvent.click(screen.getByRole("button", { name: "Add day" }));
    const other = await screen.findByRole("group", { name: "Other days" });
    expect(await within(other).findByRole("button", { name: "Day 3, no stay" })).toHaveAttribute("aria-expanded", "true");
    expect(within(other).getByText("content of A-new")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Lisbon/ })).toHaveAttribute("aria-expanded", "true");
  });

  it("unfolds the city of a new day that belongs to a stay", async () => {
    const A = trip("A", ["Lisbon", "Porto"]);
    function Harness() {
      const [selected, setSelected] = useState<string | null>(null);
      const e = { newDay: async () => "A-d1", stepNights: vi.fn() } as unknown as ReturnType<typeof useDayEdits>;
      return list(A, { edits: e, selectedId: selected, onSelect: setSelected });
    }
    render(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: "Add day" }));
    expect(await screen.findByRole("button", { name: /^Porto/ })).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("button", { name: "Day 2" })).toHaveAttribute("aria-expanded", "true");
  });
});
