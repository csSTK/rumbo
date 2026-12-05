import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DayTitle } from "./DayTitle";

afterEach(cleanup);

function setup(props: Partial<React.ComponentProps<typeof DayTitle>> = {}) {
  const onRename = vi.fn();
  render(<DayTitle number={2} title={null} canEdit onRename={onRename} {...props} />);
  return onRename;
}

describe("DayTitle", () => {
  it("shows the title, and Day N without one", () => {
    setup({ title: "Arrive in Porto" });
    expect(screen.getByRole("heading", { name: "Arrive in Porto" })).toBeInTheDocument();
    cleanup();
    setup();
    expect(screen.getByRole("heading", { name: "Day 2" })).toBeInTheDocument();
  });

  it("renames on Enter", async () => {
    const onRename = setup({ title: "Old" });
    await userEvent.click(screen.getByRole("button", { name: "Rename Day 2" }));
    const input = screen.getByRole("textbox", { name: "Day title" });
    await userEvent.clear(input);
    await userEvent.type(input, "  Port wine{Enter}");
    expect(onRename).toHaveBeenCalledWith("Port wine");
  });

  it("saves on blur", async () => {
    const onRename = setup();
    await userEvent.click(screen.getByRole("button", { name: "Rename Day 2" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Day title" }), "Beach");
    await userEvent.tab();
    expect(onRename).toHaveBeenCalledWith("Beach");
  });

  it("cancels on Escape", async () => {
    const onRename = setup({ title: "Old" });
    await userEvent.click(screen.getByRole("button", { name: "Rename Day 2" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Day title" }), "x{Escape}");
    expect(onRename).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Old" })).toBeInTheDocument();
  });

  it("clears the title when emptied and does not save an unchanged one", async () => {
    const onRename = setup({ title: "Old" });
    await userEvent.click(screen.getByRole("button", { name: "Rename Day 2" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Day title" }), "{Enter}");
    expect(onRename).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Rename Day 2" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "Day title" }));
    await userEvent.keyboard("{Enter}");
    expect(onRename).toHaveBeenCalledWith(null);
  });

  it("is read-only for viewers", () => {
    setup({ canEdit: false, title: "Old" });
    expect(screen.getByRole("heading", { name: "Old" })).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
