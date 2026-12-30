import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { renderWithI18n } from "../../../test/renderWithI18n";
import type { Day } from "../api";
import { DayMoreMenu } from "./DayMoreMenu";
import { journalRow, mediaResponse } from "../day/dayContentTestSeed";

// jsdom has no scrollIntoView. Tests that stub it define it per test; afterEach puts the original back.
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalScrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
  else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  await db.clearAll();
});

const day = (id: string, position: number, stops = 0): Day =>
  ({
    id, trip_id: "t", position, title: null, notes: null, overnight_stop_id: null, stay_id: null, lodging_id: null, version: 1,
    stops: Array.from({ length: stops }, (_, i) => ({ id: `${id}-s${i}` })),
  }) as unknown as Day;

type Role = "owner" | "editor" | "viewer";

async function renderMenu(o: { role?: Role; index?: number; dayCount?: number; stops?: number; open?: boolean; optimise?: boolean; onRemoveDay?: (id: string) => void; onMoveDay?: (id: string, pos: number) => void; onOpenChange?: (open: boolean) => void; photos?: Record<string, number> } = {}) {
  vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(mediaResponse(url, o.photos) ?? Response.json({ code: "nf", message: "no" }, { status: 404 }))));
  // The delete confirm reads what hangs off the day from the local store.
  void db.days.put({ id: "d2", version: 1, deleted_at: null, trip_id: "t", position: 1, title: null, notes: null, lodging_id: null } as never);
  void db.stops.bulkPut(Array.from({ length: o.stops ?? 0 }, (_, i) => ({ id: `d2-s${i}`, version: 1, deleted_at: null, day_id: "d2", position: i })) as never[]);
  const role = o.role ?? "owner";
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tray = { candidates: [], add: vi.fn(), remove: vi.fn(), clear: vi.fn() } as never;
  const props = {
    tripId: "t",
    day: day("d2", o.index ?? 1, o.stops ?? 0),
    index: o.index ?? 1,
    dayCount: o.dayCount ?? 3,
    dayLabel: "Day 2",
    role,
    canEdit: role !== "viewer",
    transportRows: [],
    travelDay: false,
    onAddTransport: role === "viewer" ? undefined : vi.fn(),
    onOptimise: o.optimise ? vi.fn() : undefined,
    onMoveDay: o.onMoveDay ?? vi.fn(),
    onRemoveDay: o.onRemoveDay ?? vi.fn(),
    onAddIdea: vi.fn(),
    tray,
    onPollMarkers: vi.fn(),
    open: o.open ?? true,
    onOpenChange: o.onOpenChange ?? vi.fn(),
  };
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <DayMoreMenu {...props} />
    </QueryClientProvider>,
  );
  return props;
}

describe("DayMoreMenu", () => {
  it("hides the tools while closed and reports the open state on its button", async () => {
    const onOpenChange = vi.fn();
    renderMenu({ open: false, onOpenChange });
    const button = screen.getByRole("button", { name: "More for this day" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Delete day" })).not.toBeInTheDocument();
    await userEvent.click(button);
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("closes from its button when open", async () => {
    const onOpenChange = vi.fn();
    renderMenu({ open: true, onOpenChange });
    const button = screen.getByRole("button", { name: "More for this day" });
    expect(button).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(button);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each(["owner", "editor"] as const)("offers an %s move, delete, add transport and the own notes", async (role) => {
    renderMenu({ role, optimise: true });
    for (const name of ["Move day earlier", "Move day later", "Delete day", "Optimise order", "Add transport"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(await screen.findByRole("textbox", { name: "My private note" })).toBeEnabled();
    expect(screen.getByRole("heading", { name: "Journal" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import GPX" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export this day as GPX" })).toBeInTheDocument();
  });

  it("gives a viewer only their own notes and the journal to read", async () => {
    renderMenu({ role: "viewer" });
    expect(await screen.findByRole("textbox", { name: "My private note" })).toBeEnabled();
    expect(screen.getByRole("heading", { name: "Journal" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export this day as GPX" })).toBeEnabled();
    for (const name of ["Move day earlier", "Move day later", "Delete day", "Optimise order", "Add transport", "Import GPX", "Add photos"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    expect(screen.queryByRole("textbox", { name: "Your note for this day" })).not.toBeInTheDocument();
  });

  it("lets an editor start a vote for the day and hides it from viewers", async () => {
    renderMenu({ role: "editor" });
    expect(screen.queryByRole("textbox", { name: "Question" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start a vote" }));
    expect(await screen.findByRole("textbox", { name: "Question" })).toBeInTheDocument();
    cleanup();
    renderMenu({ role: "viewer" });
    expect(screen.queryByRole("button", { name: "Start a vote" })).not.toBeInTheDocument();
  });

  it("scrolls the new-vote form into view and focuses its heading after Start a vote", async () => {
    const scroll = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: scroll, configurable: true, writable: true });
    renderMenu({ role: "editor" });
    await userEvent.click(screen.getByRole("button", { name: "Start a vote" }));
    const heading = await screen.findByRole("heading", { name: "New vote" });
    expect(heading).toHaveFocus();
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: "start" }));
  });

  it("leaves no scrollIntoView stub for the tests after the scroll test", () => {
    // jsdom has no scrollIntoView; the stub of the test above must be gone here.
    expect((Element.prototype as { scrollIntoView?: unknown }).scrollIntoView).toBeUndefined();
  });

  it("offers no Optimise order unless the day can be optimised", () => {
    renderMenu({ optimise: false });
    expect(screen.queryByRole("button", { name: "Optimise order" })).not.toBeInTheDocument();
  });

  it("moves the day earlier and later, disabled at the ends", async () => {
    const onMoveDay = vi.fn();
    renderMenu({ index: 1, onMoveDay });
    await userEvent.click(screen.getByRole("button", { name: "Move day earlier" }));
    await userEvent.click(screen.getByRole("button", { name: "Move day later" }));
    expect(onMoveDay).toHaveBeenNthCalledWith(1, "d2", 0);
    expect(onMoveDay).toHaveBeenNthCalledWith(2, "d2", 2);
    cleanup();
    renderMenu({ index: 0 });
    expect(screen.getByRole("button", { name: "Move day earlier" })).toBeDisabled();
  });

  it("asks before deleting a day and says how many stops go with it", async () => {
    const onRemoveDay = vi.fn();
    renderMenu({ stops: 2, onRemoveDay });
    await userEvent.click(screen.getByRole("button", { name: "Delete day" }));
    const dialog = await screen.findByRole("alertdialog");
    await vi.waitFor(() => expect(dialog).toHaveTextContent("This also removes 2 stops."));
    expect(onRemoveDay).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onRemoveDay).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Delete day" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    expect(onRemoveDay).toHaveBeenCalledWith("d2");
  });

  it("names the journal notes and photos of a day without stops before deleting it", async () => {
    await db.journal_entries.put(journalRow("j1", "d2"));
    await renderMenu({ photos: { d2: 4 } });
    await userEvent.click(screen.getByRole("button", { name: "Delete day" }));
    const dialog = await screen.findByRole("alertdialog");
    await vi.waitFor(() => expect(dialog).toHaveTextContent("This also removes 1 journal note and 4 photos."));
  });
});
