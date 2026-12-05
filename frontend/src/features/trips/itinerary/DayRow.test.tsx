import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "../../../test/renderWithI18n";
import type { Day, Issue } from "../api";
import { DayRow } from "./DayRow";
import { dayMeta } from "./dayMeta";

const stop = (id: string, arrival: string | null) => ({ id, planned_arrival: arrival }) as unknown as Day["stops"][number];
const day = (stops: Day["stops"], title: string | null = null) => ({ id: "d1", title, stops }) as unknown as Day;
const issue = { day_id: "d1", severity: "warning", code: "budget", message: "Over budget.", stop_id: null } as unknown as Issue;

function row(d: Day, language: "en" | "de", issues: Issue[] = [], canEdit = true) {
  renderWithI18n(
    <ul>
      <DayRow day={d} number={2} date="2026-12-01" meta={dayMeta(d, issues, canEdit)} open={false} onToggle={vi.fn()} />
    </ul>,
    { language },
  );
}

describe("DayRow", () => {
  it("shows the stop count and arrival time in English", () => {
    row(day([stop("a", "09:00:00"), stop("b", "18:30:00")], "Old town"), "en");
    expect(screen.getByRole("button", { name: "Day 2: Old town" })).toHaveAccessibleDescription("2 stops · arrives 18:30");
    expect(screen.getByText("Tue")).toBeInTheDocument();
  });

  it("shows the stop count and arrival time in German", () => {
    row(day([stop("a", "18:30:00")]), "de");
    expect(screen.getByRole("button", { name: "Tag 2" })).toHaveAccessibleDescription("1 Stopp · Ankunft 18:30");
  });

  it("shows the first warning instead of the counts", () => {
    row(day([stop("a", null)]), "en", [issue]);
    expect(screen.getByRole("button", { name: "Day 2" })).toHaveAccessibleDescription("Over budget.");
  });

  it("shows the Ideas chip on an empty day", () => {
    row(day([]), "en");
    expect(screen.getByText("Ideas")).toBeInTheDocument();
  });

  it("describes an empty day's row with its Ideas chip for assistive tech", () => {
    row(day([]), "en");
    expect(screen.getByRole("button", { name: "Day 2" })).toHaveAccessibleDescription(/^\s*Ideas$/);
  });

  it("scrolls into view only when the row goes from closed to open, not when it mounts open", () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    const d = day([stop("a", null)]);
    const ui = (open: boolean) => (
      <ul>
        <DayRow day={d} number={1} date={null} meta={dayMeta(d, [], true)} open={open} onToggle={vi.fn()} />
      </ul>
    );
    const first = renderWithI18n(ui(true));
    expect(scrollIntoView).not.toHaveBeenCalled();
    first.unmount();
    const second = renderWithI18n(ui(false));
    second.rerender(ui(true));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("scrolls a just-created day that mounts open, once", () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    const d = day([]);
    const onScrolled = vi.fn();
    renderWithI18n(
      <ul>
        <DayRow day={d} number={1} date={null} meta={dayMeta(d, [], true)} open scrollRequest onScrolled={onScrolled} onToggle={vi.fn()} />
      </ul>,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(onScrolled).toHaveBeenCalledTimes(1);
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("calls the German chip Ideen, and a viewer gets none", () => {
    row(day([]), "de");
    expect(screen.getByText("Ideen")).toBeInTheDocument();
  });

  it("shows no chip to a viewer", () => {
    row(day([]), "en", [], false);
    expect(screen.queryByText("Ideas")).not.toBeInTheDocument();
  });

  it("opening another day scrolls only the newly opened row, to its top", () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    const a = { ...day([stop("a", null)]), id: "a" } as Day;
    const b = { ...day([stop("b", null)]), id: "b" } as Day;
    const ui = (openId: string) => (
      <ul>
        {[a, b].map((d, i) => (
          <DayRow key={d.id} day={d} number={i + 1} date={null} meta={dayMeta(d, [], true)} open={d.id === openId} onToggle={vi.fn()}>
            <p>{`content ${d.id}`}</p>
          </DayRow>
        ))}
      </ul>
    );
    const view = renderWithI18n(ui("a"));
    expect(scrollIntoView).not.toHaveBeenCalled();
    view.rerender(ui("b"));
    expect(screen.queryByText("content a")).not.toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByText("content b").closest("li"));
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });
});
