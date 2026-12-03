import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ContextMenu, DropdownMenu, type MenuEntry } from "@/components/ui/Menu.js";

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

function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(node));
}

function renderMenu(items: MenuEntry[]) {
  const onClose = vi.fn();
  render(<ContextMenu x={10} y={10} items={items} onClose={onClose} />);
  return onClose;
}

const menus = () => document.querySelectorAll(".ui-menu");
const item = (label: string) =>
  [...document.querySelectorAll<HTMLElement>(".ui-menu-item")].find((el) => el.textContent?.startsWith(label))!;
const active = () => document.querySelector<HTMLElement>(".ui-menu-item[data-active]")?.textContent;
// React derives onMouseEnter/onMouseLeave from mouseover/mouseout.
const hover = (el: Element) => act(() => {
  el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
});
const unhover = (el: Element) => act(() => {
  el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
});
const key = (k: string) => act(() => {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
});
const press = (el: Element) => act(() => {
  el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
});

describe("ContextMenu", () => {
  it("renders items, group labels and separators, and closes after an item runs", () => {
    const copy = vi.fn();
    const onClose = renderMenu([
      { type: "label", label: "Message" },
      { label: "Copy", onClick: copy, shortcut: "Mod+C" },
      { type: "separator" },
      { label: "Delete", danger: true },
    ]);

    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(document.querySelector(".ui-menu-label")?.textContent).toBe("Message");
    expect(item("Delete").dataset.danger).toBeDefined();
    expect(item("Copy").getAttribute("aria-keyshortcuts")).toBe("Mod+C");

    act(() => item("Copy").click());
    expect(copy).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("closes before running the item, so an item can replace the menu in its owner's state", () => {
    const calls: string[] = [];
    const onClose = renderMenu([{ label: "Edit channel", onClick: () => calls.push("open settings") }]);
    onClose.mockImplementation(() => calls.push("close"));

    act(() => item("Edit channel").click());
    expect(calls).toEqual(["close", "open settings"]);
  });

  it("stays open after a keepOpen item, and marks checkable items", () => {
    const toggle = vi.fn();
    const onClose = renderMenu([{ label: "Mute @mentions", checked: true, onClick: toggle, keepOpen: true }]);

    expect(item("Mute @mentions").getAttribute("role")).toBe("menuitemcheckbox");
    expect(item("Mute @mentions").getAttribute("aria-checked")).toBe("true");
    act(() => item("Mute @mentions").click());
    expect(toggle).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("opens a submenu on hover and closes it shortly after the pointer leaves", () => {
    vi.useFakeTimers();
    const pick = vi.fn();
    renderMenu([{ label: "Mute", submenu: [{ label: "1 hour", onClick: pick }] }, { label: "Other" }]);

    hover(item("Mute"));
    expect(menus()).toHaveLength(2);
    expect(item("Mute").getAttribute("aria-expanded")).toBe("true");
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

  it("closes on an outside press or Escape, not on a press inside", () => {
    const onClose = renderMenu([{ label: "Copy" }]);

    press(item("Copy"));
    expect(onClose).not.toHaveBeenCalled();

    press(document.body);
    key("Escape");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("moves through enabled items with the arrow keys, Home, End and typing, and runs one with Enter", () => {
    const remove = vi.fn();
    renderMenu([
      { label: "Copy" },
      { label: "Pin", disabled: true },
      { type: "separator" },
      { label: "Reply" },
      { label: "Delete", onClick: remove },
    ]);

    expect(document.activeElement?.getAttribute("role")).toBe("menu");
    key("ArrowDown");
    expect(active()).toBe("Copy");
    key("ArrowDown");
    expect(active()).toBe("Reply");
    key("ArrowUp");
    key("ArrowUp");
    expect(active()).toBe("Delete");
    key("Home");
    expect(active()).toBe("Copy");
    key("End");
    expect(active()).toBe("Delete");
    key("r");
    expect(active()).toBe("Reply");
    expect(document.activeElement).toBe(item("Reply"));

    key("End");
    key("Enter");
    expect(remove).toHaveBeenCalled();
  });

  it("opens a submenu with ArrowRight, leaves it with ArrowLeft, and Escape closes only the submenu", () => {
    const onClose = renderMenu([{ label: "Notify", submenu: [{ label: "All" }, { label: "None" }] }]);

    key("ArrowDown");
    key("ArrowRight");
    expect(menus()).toHaveLength(2);
    expect(active()).toBe("Notify");
    expect(document.activeElement).toBe(item("All"));

    key("ArrowLeft");
    expect(menus()).toHaveLength(1);
    expect(document.activeElement).toBe(item("Notify"));

    key("ArrowRight");
    key("Escape");
    expect(menus()).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    key("Escape");
    expect(onClose).toHaveBeenCalled();
  });
});

describe("DropdownMenu", () => {
  it("opens from its trigger with the keyboard, then hands focus back when an item runs", () => {
    const pin = vi.fn();
    render(<DropdownMenu trigger={<button>More</button>} items={[{ label: "Pin", onClick: pin }]} />);
    const trigger = document.querySelector("button")!;
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");

    act(() => trigger.focus());
    act(() => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(item("Pin"));

    key("Enter");
    expect(pin).toHaveBeenCalled();
    expect(menus()).toHaveLength(0);
    expect(document.activeElement).toBe(trigger);
  });
});
