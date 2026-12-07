import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { open as shellOpen } from "@tauri-apps/plugin-shell";
import type { MenuEntry } from "@/components/ui/index.js";
import { MessageGuard } from "@/components/chat/formatting/MessageGuard.js";
import { closeLinkConfirmation, linkAt } from "@/components/chat/formatting/confirmLink.js";
import { MessageRow } from "@/components/chat/MessageRow.js";
import { messageMenuEntries } from "@/components/chat/messageActions.js";
import { renderMessage } from "@/components/chat/renderMessage.js";
import { render, root, setupRender } from "@/test/render.js";

setupRender();

const ctx = { customEmojis: [], apiBase: "/api", memberNames: new Set<string>(), selfUsername: "noah" };
const LOOK_ALIKE = "https://xn--l-7sba6dbr.com/notes?a=1&b=2";

/** A message as the lists draw it: a row with its id, holding the rendered text. */
function row(text: string, id = "m1") {
  const el = document.createElement("div");
  el.className = "msg";
  el.dataset.messageId = id;
  el.innerHTML = `<div class="msg-body"><span>${renderMessage(text, ctx).html}</span></div>`;
  document.body.appendChild(el);
  return el;
}

/**
 * A press, and what came of it: whether the guard kept the webview from following it, and whether
 * anything after the guard heard it (the shell's own link handler listens on body; this stands in
 * for it, and keeps jsdom from following a plain link itself).
 */
function press(el: Element, type = "click", init: MouseEventInit = {}) {
  let preventedBefore: boolean | null = null;
  const body = (e: Event) => {
    preventedBefore = e.defaultPrevented;
    e.preventDefault();
  };
  document.body.addEventListener(type, body);
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  act(() => {
    el.dispatchEvent(event);
  });
  document.body.removeEventListener(type, body);
  return { prevented: preventedBefore ?? event.defaultPrevented, heardAfter: preventedBefore !== null };
}

const dialog = () => document.querySelector<HTMLElement>("[role='dialog']");
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;

beforeEach(() => {
  vi.mocked(shellOpen).mockClear();
  closeLinkConfirmation();
  render(<MessageGuard />);
});

afterEach(() => {
  for (const el of document.body.querySelectorAll(":scope > .msg")) el.remove();
});

describe("masked links", () => {
  it("never open from a click: the dialog shows the whole address and its host, and nothing else hears the click", () => {
    const link = row("read [the notes](https://раураl.com/notes?a=1&b=2)").querySelector("a")!;
    expect(link.hasAttribute("target")).toBe(false);
    expect(press(link)).toEqual({ prevented: true, heardAfter: false });
    expect(dialog()?.querySelector(".msg-link-confirm-host")?.textContent).toBe("xn--l-7sba6dbr.com");
    expect(dialog()?.querySelector(".msg-link-confirm-url")?.textContent).toBe(LOOK_ALIKE);
    expect(shellOpen).not.toHaveBeenCalled();
  });

  it("open exactly the address shown, through the system browser, on Open", async () => {
    press(row("[the notes](https://раураl.com/notes?a=1&b=2)").querySelector("a")!);
    await act(async () => button("Open").click());
    expect(shellOpen).toHaveBeenCalledTimes(1);
    expect(shellOpen).toHaveBeenCalledWith(LOOK_ALIKE);
  });

  it("open nothing on Cancel", async () => {
    press(row("[the notes](https://a.example/notes)").querySelector("a")!);
    await act(async () => button("Cancel").click());
    expect(shellOpen).not.toHaveBeenCalled();
  });

  it("ask the same way for a middle click, and the keyboard's Enter (a click with no pointer)", () => {
    const link = row("[the notes](https://a.example/notes)").querySelector("a")!;
    expect(press(link, "mousedown", { button: 1 }).prevented).toBe(true);
    expect(press(link, "auxclick", { button: 1 })).toEqual({ prevented: true, heardAfter: false });
    expect(dialog()?.textContent).toContain("https://a.example/notes");
    act(() => button("Cancel").click());
    expect(press(link, "click", { detail: 0 })).toEqual({ prevented: true, heardAfter: false });
    expect(dialog()?.textContent).toContain("https://a.example/notes");
  });

  it("show where they go when pointed at or reached from the keyboard", () => {
    vi.useFakeTimers();
    try {
      const link = row("[the notes](https://a.example/notes)").querySelector("a")!;
      act(() => {
        link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      expect(document.querySelector("[role='tooltip']")).toBeNull();
      act(() => vi.advanceTimersByTime(600));
      const tip = document.querySelector("[role='tooltip']");
      expect(tip?.textContent).toBe("https://a.example/notes");
      expect(link.getAttribute("aria-describedby")).toBe(tip?.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leave plain links to the shell's own handler", () => {
    const link = row("https://a.example/plain").querySelector("a")!;
    expect(link.getAttribute("target")).toBe("_blank");
    expect(press(link)).toEqual({ prevented: false, heardAfter: true });
    expect(dialog()).toBeNull();
  });

  it("ask first from the message menu's Open link, whose Copy link copies the real address", () => {
    const link = row("[docs](https://a.example/docs)").querySelector("a")!;
    const entries = messageMenuEntries(
      { canReact: false, canReply: false, canEdit: false, canDelete: false, hasText: true, ...linkAt(link) },
      { reply: () => {}, copyText: () => {} },
    );
    const choose = (label: string) => {
      const entry: MenuEntry | undefined = entries.find((e) => "label" in e && e.label === label);
      act(() => {
        if (entry && "onClick" in entry) entry.onClick?.();
      });
    };
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    choose("Copy link");
    expect(writeText).toHaveBeenCalledWith("https://a.example/docs");
    choose("Open link");
    expect(dialog()?.textContent).toContain("https://a.example/docs");
    expect(shellOpen).not.toHaveBeenCalled();
  });
});

describe("spoilers", () => {
  it("reveal on a click, one at a time, and a click on a hidden one never reaches a link in it", () => {
    const message = row("||one|| ||two [link](https://a.example)||");
    const [first, second] = message.querySelectorAll<HTMLElement>(".msg-spoiler");
    expect(press(first).prevented).toBe(true);
    expect(first.hasAttribute("data-revealed")).toBe(true);
    expect(second.hasAttribute("data-revealed")).toBe(false);
    const link = second.querySelector("a")!;
    expect(press(link)).toEqual({ prevented: true, heardAfter: false });
    expect(second.hasAttribute("data-revealed")).toBe(true);
    expect(dialog()).toBeNull();
    // Revealed, its link asks like any other.
    press(link);
    expect(dialog()?.textContent).toContain("https://a.example/");
  });

  it("reveal from the keyboard, then read as text", () => {
    const [first, second] = row("||one|| ||two||").querySelectorAll<HTMLElement>(".msg-spoiler");
    expect(first.getAttribute("role")).toBe("button");
    expect(first.tabIndex).toBe(0);
    for (const [spoiler, key] of [[first, "Enter"], [second, " "]] as const) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => {
        spoiler.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(spoiler.hasAttribute("data-revealed")).toBe(true);
      expect(spoiler.hasAttribute("role")).toBe(false);
      expect(spoiler.hasAttribute("aria-label")).toBe(false);
      expect(spoiler.tabIndex).toBe(-1);
    }
  });

  it("stay revealed while the row changes around them, as it does when pointed at", () => {
    const body = renderMessage("||one|| and ||two||", ctx);
    const props = {
      message: { id: "m8", content: "||one|| and ||two||", createdAt: "2026-12-07T10:00:00Z" }, body, head: true, authorName: "tim",
      authorImage: null, replyAuthorImage: null, mentionsMe: false, own: false, active: false, focusTarget: false, toolbar: undefined,
      onHover: () => {}, onContextMenu: () => {}, onKeyDown: () => {},
    };
    act(() => root.render(<><MessageGuard /><MessageRow {...props} /></>));
    const spoiler = document.querySelector<HTMLElement>("[data-message-id='m8'] .msg-spoiler")!;
    press(spoiler);
    // Pointed at: the row shows its toolbar and tint, and its text stays as it is.
    act(() => root.render(<><MessageGuard /><MessageRow {...props} active toolbar={<div className="msg-toolbar" />} /></>));
    expect(spoiler.isConnected).toBe(true);
    expect(spoiler.hasAttribute("data-revealed")).toBe(true);
  });

  it("hide again when an edit changes them, and stay revealed when it doesn't", () => {
    const props = (content: string) => ({
      message: { id: "m9", content, createdAt: "2026-12-07T10:00:00Z" }, body: renderMessage(content, ctx), head: true,
      authorName: "tim", authorImage: null, replyAuthorImage: null, mentionsMe: false, own: false, active: false,
      focusTarget: false, toolbar: undefined, onHover: () => {}, onContextMenu: () => {}, onKeyDown: () => {},
    });
    const spoilers = () => [...document.querySelectorAll<HTMLElement>("[data-message-id='m9'] .msg-spoiler")];
    act(() => root.render(<><MessageGuard /><MessageRow {...props("||one|| and ||two||")} /></>));
    for (const spoiler of spoilers()) press(spoiler);
    act(() => root.render(<><MessageGuard /><MessageRow {...props("||one|| and ||a new ending||")} /></>));
    expect(spoilers().map((s) => s.hasAttribute("data-revealed"))).toEqual([true, false]);
  });

  it("stay revealed when the list draws the row again, as it does after scrolling it out of view", () => {
    const body = renderMessage("||one|| and ||two||", ctx);
    const props = {
      message: { id: "m7", content: "||one|| and ||two||", createdAt: "2026-12-07T10:00:00Z" }, body, head: true, authorName: "tim",
      authorImage: null, replyAuthorImage: null, mentionsMe: false, own: false, active: false, focusTarget: false, toolbar: undefined,
      onHover: () => {}, onContextMenu: () => {}, onKeyDown: () => {},
    };
    // The row, as the list mounts it; reveal the second spoiler.
    act(() => root.render(<><MessageGuard /><MessageRow {...props} /></>));
    const second = () => document.querySelectorAll<HTMLElement>("[data-message-id='m7'] .msg-spoiler")[1];
    press(second());
    expect(second().hasAttribute("data-revealed")).toBe(true);
    // Out of the window, then back: a fresh row from the same HTML.
    act(() => root.render(<MessageGuard />));
    expect(document.querySelector("[data-message-id='m7']")).toBeNull();
    act(() => root.render(<><MessageGuard /><MessageRow {...props} /></>));
    const [first] = document.querySelectorAll<HTMLElement>("[data-message-id='m7'] .msg-spoiler");
    expect(first.hasAttribute("data-revealed")).toBe(false);
    expect(second().hasAttribute("data-revealed")).toBe(true);
  });
});
