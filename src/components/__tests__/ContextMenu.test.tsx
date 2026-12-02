import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ContextMenu, type ContextMenuEntry } from "@/components/ContextMenu.js";

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function renderMenu(items: ContextMenuEntry[]) {
  const onClose = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<ContextMenu x={10} y={10} items={items} onClose={onClose} />));
  return onClose;
}

const menus = () => document.querySelectorAll(".context-menu");
const item = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".context-menu-item")].find((b) => b.textContent === label)!;
// React derives onMouseEnter/onMouseLeave from mouseover/mouseout.
const hover = (el: Element) => act(() => {
  el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
});
const unhover = (el: Element) => act(() => {
  el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
});

describe("ContextMenu", () => {
  it("renders items and separators, and runs an item's action on click", () => {
    const copy = vi.fn();
    renderMenu([{ label: "Copy", onClick: copy }, { type: "separator" }, { label: "Delete", danger: true }]);

    expect(document.querySelectorAll(".context-menu-separator")).toHaveLength(1);
    expect(item("Delete").classList).toContain("danger");
    act(() => item("Copy").click());
    expect(copy).toHaveBeenCalled();
  });

  it("opens a submenu on hover and closes it shortly after the pointer leaves", () => {
    vi.useFakeTimers();
    const pick = vi.fn();
    renderMenu([{ label: "Mute", submenu: [{ label: "1 hour", onClick: pick }] }, { label: "Other" }]);

    hover(item("Mute"));
    expect(menus()).toHaveLength(2);
    act(() => item("1 hour").click());
    expect(pick).toHaveBeenCalled();

    unhover(item("Mute"));
    hover(menus()[1]);
    act(() => vi.advanceTimersByTime(200));
    expect(menus()).toHaveLength(2);

    unhover(menus()[1]);
    act(() => vi.advanceTimersByTime(200));
    expect(menus()).toHaveLength(1);
  });

  it("closes the submenu when another item is hovered", () => {
    renderMenu([{ label: "Mute", submenu: [{ label: "1 hour" }] }, { label: "Other" }]);
    hover(item("Mute"));
    hover(item("Other"));
    expect(menus()).toHaveLength(1);
  });

  it("closes on an outside click or Escape, not on a click inside", () => {
    const onClose = renderMenu([{ label: "Copy" }]);

    act(() => item("Copy").dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(onClose).not.toHaveBeenCalled();

    act(() => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
