import { describe, it, expect, vi } from "vitest";
import type { MenuEntry } from "@/components/ui/index.js";
import { messageMenuEntries, type MessageCapabilities } from "@/components/chat/messageActions.js";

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
