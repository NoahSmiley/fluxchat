import { describe, it, expect } from "vitest";
import { Titlebar } from "@/components/Titlebar.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

describe("Titlebar", () => {
  it("keeps the window buttons out of the tab order, as the system's own are, and the zoom controls in it", () => {
    render(<Titlebar />);
    const windowButtons = [...container.querySelectorAll<HTMLButtonElement>(".mac-dot, .window-control")];
    expect(windowButtons.length).toBe(3);
    for (const button of windowButtons) expect(button.tabIndex, button.getAttribute("aria-label")!).toBe(-1);
    const zoom = [...container.querySelectorAll<HTMLButtonElement>(".zoom-controls button")];
    expect(zoom.map((b) => b.tabIndex)).toEqual([0, 0, 0]);
  });
});
