import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronUpIcon,
  ClockIcon,
  ErrorIcon,
  GripIcon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  RouteIcon,
  TrashIcon,
  WarningIcon,
} from "./icons";

const ICONS = [
  ["GripIcon", GripIcon, "20"],
  ["TrashIcon", TrashIcon, "20"],
  ["PlusIcon", PlusIcon, "20"],
  ["PencilIcon", PencilIcon, "20"],
  ["ChevronLeftIcon", ChevronLeftIcon, "20"],
  ["MinusIcon", MinusIcon, "20"],
  ["ChevronUpIcon", ChevronUpIcon, "20"],
  ["ChevronDownIcon", ChevronDownIcon, "20"],
  ["ClockIcon", ClockIcon, "14"],
  ["RouteIcon", RouteIcon, "14"],
  ["WarningIcon", WarningIcon, "14"],
  ["ErrorIcon", ErrorIcon, "14"],
] as const;

describe("day icons (Lucide)", () => {
  it.each(ICONS)("%s is a decorative Lucide svg with a 2px currentColor stroke", (_n, Icon, size) => {
    const { container } = render(<Icon />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("class")).toContain("lucide");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.getAttribute("stroke")).toBe("currentColor");
    expect(svg?.getAttribute("stroke-width")).toBe("2");
    expect(svg?.getAttribute("width")).toBe(size);
    expect(svg?.getAttribute("height")).toBe(size);
  });
});
