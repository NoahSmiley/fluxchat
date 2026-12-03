import { describe, it, expect, beforeEach } from "vitest";
import { placeFloating, pointRect } from "@/components/ui/internal/position.js";

const menu = { width: 200, height: 300 };

beforeEach(() => {
  Object.defineProperty(document.documentElement, "clientWidth", { value: 1000, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
});

describe("placeFloating", () => {
  it("opens below and to the right of a point when there's room", () => {
    expect(placeFloating(pointRect(100, 100), menu, { offset: 0 })).toEqual({ left: 100, top: 100, side: "bottom" });
  });

  it("opens up and to the left of a point near the bottom-right corner", () => {
    expect(placeFloating(pointRect(950, 700), menu, { offset: 0 })).toEqual({ left: 750, top: 400, side: "top" });
  });

  it("keeps the box inside the viewport when neither side fits", () => {
    const tall = { width: 200, height: 780 };
    const placed = placeFloating(pointRect(500, 400), tall, { offset: 0 });
    expect(placed.top).toBeGreaterThanOrEqual(8);
    expect(placed.top + tall.height).toBeLessThanOrEqual(800 - 8 + 0.5);
  });

  it("puts a submenu on the left of its item when the right has no room", () => {
    const item = { left: 850, top: 100, right: 990, bottom: 128 };
    const placed = placeFloating(item, menu, { side: "right", offset: 2 });
    expect(placed.side).toBe("left");
    expect(placed.left).toBe(850 - 2 - 200);
  });

  it("centers on an anchor and slides back inside the edge", () => {
    const button = { left: 0, top: 20, right: 20, bottom: 40 };
    const placed = placeFloating(button, { width: 100, height: 24 }, { side: "top", align: "center", offset: 6 });
    expect(placed.side).toBe("bottom");
    expect(placed.left).toBe(8);
  });
});
