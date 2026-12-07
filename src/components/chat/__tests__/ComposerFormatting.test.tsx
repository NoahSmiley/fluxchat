import { describe, it, expect, vi } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({
  gateway: { getStatus: () => "open", onStatus: () => () => {}, send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}) },
}));

import { isMac } from "@/components/ui/index.js";
import { Composer } from "@/components/chat/Composer.js";
import { setCursorAtOffset } from "@/lib/contentEditable.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const MOD = { [isMac ? "metaKey" : "ctrlKey"]: true };

/** A selection of characters [start, end) in the field, as a person would make it. */
function select(field: HTMLElement, start: number, end: number) {
  setCursorAtOffset(field, start);
  const from = window.getSelection()!.getRangeAt(0);
  const [node, offset] = [from.startContainer, from.startOffset];
  setCursorAtOffset(field, end);
  const range = window.getSelection()!.getRangeAt(0).cloneRange();
  range.setStart(node, offset);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

function press(field: HTMLElement, key: string, mods: Partial<KeyboardEventInit> = MOD) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods });
  act(() => {
    field.dispatchEvent(event);
  });
  return event;
}

function composer(draftKey: string, text: string, onSend: () => boolean = () => true) {
  render(<Composer draftKey={draftKey} placeholder="Message general" onSend={onSend} memberNames={new Set()} />);
  const field = container.querySelector<HTMLDivElement>(".composer-field")!;
  act(() => {
    field.focus();
    field.textContent = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

describe("Composer formatting shortcuts", () => {
  it("mark the selection with Mod+B, Mod+I and Mod+U, keeping it selected, and the message goes out as typed", async () => {
    const onSend = vi.fn(() => true);
    const field = composer("fmt", "make this stand out", onSend);

    select(field, 5, 9);
    expect(press(field, "b").defaultPrevented).toBe(true);
    expect(field.textContent).toBe("make **this** stand out");
    expect(window.getSelection()?.toString()).toBe("this");
    press(field, "i");
    expect(field.textContent).toBe("make ***this*** stand out");
    press(field, "b");
    expect(field.textContent).toBe("make *this* stand out");
    press(field, "u");
    expect(field.textContent).toBe("make *__this__* stand out");
    expect(window.getSelection()?.toString()).toBe("this");

    // Nothing selected: the pair goes in at the caret, which ends up between them.
    setCursorAtOffset(field, field.textContent!.length);
    press(field, "b");
    expect(field.textContent).toBe("make *__this__* stand out****");
    expect(window.getSelection()?.anchorOffset).toBe("make *__this__* stand out**".length);

    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledWith("make *__this__* stand out****");
  });

  it("leave other keys alone", () => {
    const field = composer("fmt2", "plain");
    select(field, 0, 5);
    expect(press(field, "k").defaultPrevented).toBe(false);
    expect(press(field, "b", { ...MOD, shiftKey: true }).defaultPrevented).toBe(false);
    expect(press(field, "b", {}).defaultPrevented).toBe(false);
    expect(field.textContent).toBe("plain");
  });
});
