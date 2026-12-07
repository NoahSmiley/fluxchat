import { describe, it, expect, vi } from "vitest";
import type { MenuEntry } from "@/components/ui/index.js";
import { messageMenuEntries, type MessageCapabilities } from "@/components/chat/messageActions.js";

const labels = (entries: MenuEntry[]) => entries.map((e) => ("label" in e ? e.label : "—"));
const handlers = { react: vi.fn(), reply: vi.fn(), copyText: vi.fn(), togglePin: vi.fn() };
const theirs: MessageCapabilities = { canReact: true, canReply: true, canEdit: false, canDelete: false, hasText: true };

describe("the message menu's pin entries", () => {
  it("offer admins Pin message, or Unpin message on a pinned one, from a right-click and from More", () => {
    const admin = { ...theirs, canPin: true };
    expect(labels(messageMenuEntries(admin, handlers))).toEqual(["Add reaction", "Reply", "Pin message", "—", "Copy text"]);
    expect(labels(messageMenuEntries({ ...admin, pinned: true }, handlers, { besideToolbar: true }))).toEqual(["Unpin message", "—", "Copy text"]);

    const entry = messageMenuEntries(admin, handlers).find((e) => "label" in e && e.label === "Pin message");
    (entry as { onClick: () => void }).onClick();
    expect(handlers.togglePin).toHaveBeenCalledTimes(1);
  });

  it("offer members neither", () => {
    expect(labels(messageMenuEntries(theirs, handlers))).toEqual(["Add reaction", "Reply", "—", "Copy text"]);
    expect(labels(messageMenuEntries({ ...theirs, pinned: true }, handlers, { besideToolbar: true }))).toEqual(["Copy text"]);
  });
});
