import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { maxFloatingWidth, placeFloating, pointRect } from "@/components/ui/internal/position.js";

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

  it("keeps a list inside the dialog it opens in, aligned to the control's end", () => {
    // The noise model list: 360px wide from a 240px control near the settings sheet's right edge.
    const sheet = { left: 100, top: 40, right: 900, bottom: 760 };
    const control = { left: 620, top: 300, right: 860, bottom: 332 };
    const list = { width: 360, height: 240 };
    const placed = placeFloating(control, list, { offset: 4, bounds: sheet });
    expect(placed.left + list.width).toBe(860);
    expect(placed.left).toBeGreaterThanOrEqual(sheet.left + 8);
    // The window alone would have let it run 80px past the sheet.
    expect(placeFloating(control, list, { offset: 4 }).left).toBe(620);
  });

  it("caps a list's width to the room inside its dialog", () => {
    expect(maxFloatingWidth({ left: 100, top: 40, right: 400, bottom: 760 })).toBe(284);
    expect(maxFloatingWidth()).toBe(984);
  });

  describe("under the app's titlebar", () => {
    let titlebar: HTMLElement;
    beforeEach(() => {
      titlebar = document.createElement("div");
      titlebar.className = "titlebar";
      titlebar.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 24, width: 1000, height: 24, x: 0, y: 0, toJSON() {} });
      document.body.appendChild(titlebar);
    });
    afterEach(() => titlebar.remove());

    it("keeps a picker that fits on neither side off the window buttons", () => {
      // A message's emoji picker in a short window: too tall for the room above or below.
      const placed = placeFloating({ left: 600, top: 400, right: 630, bottom: 430 }, { width: 340, height: 480 }, { side: "top", align: "end", offset: 8 });
      expect(placed).toMatchObject({ side: "top", top: 24 + 8 });
    });

    it("counts the room above an anchor from the titlebar down", () => {
      // 52px above the anchor, but only 28 of them under the titlebar: a 40px box goes below.
      const placed = placeFloating({ left: 100, top: 60, right: 140, bottom: 80 }, { width: 100, height: 40 }, { side: "top", offset: 4 });
      expect(placed).toMatchObject({ side: "bottom", top: 84 });
    });
  });
});
