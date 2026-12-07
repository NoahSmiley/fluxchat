import { describe, it, expect, vi } from "vitest";
import type { MenuEntry } from "@/components/ui/index.js";
import { messageMenuEntries, shortcutFor, type MessageCapabilities } from "@/components/chat/messageActions.js";

const labels = (entries: MenuEntry[]) => entries.map((e) => ("label" in e ? e.label : "—"));
const handlers = { react: vi.fn(), reply: vi.fn(), edit: vi.fn(), copyText: vi.fn(), remove: vi.fn() };
const own: MessageCapabilities = { canReact: true, canReply: true, canEdit: true, canDelete: true, hasText: true };

describe("messageMenuEntries", () => {
  it("has every action on a right-click", () => {
    expect(labels(messageMenuEntries(own, handlers))).toEqual(["Add reaction", "Reply", "Edit message", "—", "Copy text", "—", "Delete message"]);
  });

  it("leaves out what the toolbar has when opened from its More", () => {
    expect(labels(messageMenuEntries(own, handlers, { besideToolbar: true }))).toEqual(["Copy text", "—", "Delete message"]);
    const theirs = { ...own, canEdit: false, canDelete: false };
    expect(labels(messageMenuEntries(theirs, handlers, { besideToolbar: true }))).toEqual(["Copy text"]);
    // Someone else's photo with no text: nothing left, so the toolbar shows no More.
    expect(messageMenuEntries({ ...theirs, hasText: false }, handlers, { besideToolbar: true })).toEqual([]);
  });
});

describe("threads in the message's actions", () => {
  const thread = vi.fn();
  const toggleFollow = vi.fn();
  const channelMessage: MessageCapabilities = { ...own, canThread: true };

  it("starts a thread next to Reply, as the toolbar does, with T, and leaves it out of More", () => {
    const menu = messageMenuEntries(channelMessage, { ...handlers, thread, toggleFollow });
    expect(labels(menu)).toEqual(["Add reaction", "Reply", "Create thread", "Edit message", "—", "Copy text", "—", "Delete message"]);
    expect(menu.find((e) => "label" in e && e.label === "Create thread")).toMatchObject({ shortcut: "T" });
    expect(labels(messageMenuEntries(channelMessage, { ...handlers, thread, toggleFollow }, { besideToolbar: true })))
      .toEqual(["Copy text", "—", "Delete message"]);
  });

  it("opens the thread a message started, and follows or unfollows it, from the right-click menu and More", () => {
    const started = { ...channelMessage, hasThread: true };
    expect(labels(messageMenuEntries(started, { ...handlers, thread, toggleFollow })).slice(0, 5))
      .toEqual(["Add reaction", "Reply", "Open thread", "Follow thread", "Edit message"]);
    expect(labels(messageMenuEntries({ ...started, followingThread: true }, { ...handlers, thread, toggleFollow }, { besideToolbar: true })))
      .toEqual(["Unfollow thread", "—", "Copy text", "—", "Delete message"]);
    // A message without a thread has nothing to follow; a thread's own messages start none.
    expect(labels(messageMenuEntries(channelMessage, { ...handlers, thread, toggleFollow }))).not.toContain("Follow thread");
    expect(labels(messageMenuEntries(own, { ...handlers, thread, toggleFollow }))).not.toContain("Create thread");
  });

  it("maps T on a focused message to its thread", () => {
    const key = (k: string, mods = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, ...mods });
    expect(shortcutFor(key("t"), true)).toBe("thread");
    expect(shortcutFor(key("T"), false)).toBe("thread");
    expect(shortcutFor(key("t", { metaKey: true }), true)).toBeNull();
  });
});
