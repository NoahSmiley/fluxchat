import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { Channel, Message } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getMessages: vi.fn(),
  getReactions: vi.fn(async () => []),
  getLinkPreview: vi.fn(async () => null),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { channelSnapshots } from "@/stores/chat/store.js";
import { MessageList } from "@/components/chat/MessageList.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

// jsdom lays nothing out and has no scrolling.
Element.prototype.scrollTo ??= function scrollTo() {};

const general: Channel = {
  id: "ch1", serverId: "s1", name: "general", type: "text", bitrate: null, parentId: null, position: 0, isRoom: false,
  creatorId: null, isLocked: false, createdAt: "2026-01-01",
};
const poll: Message = {
  id: "p1", channelId: "ch1", senderId: "u1", content: "Movie night? https://example.com", createdAt: "2026-12-06T09:00:00Z",
  poll: { question: "Movie night? https://example.com", answers: ["Friday", "Saturday"], multi: false, endsAt: "2099-01-01T00:00:00Z", ended: false, voterCount: 2 },
};

beforeEach(() => {
  vi.clearAllMocks();
  channelSnapshots.clear();
  useAuthStore.setState({ user: { id: "u1", email: "noah@test.com", username: "noah" } });
  useChatStore.setState({ activeServerId: "s1", channels: [general], messages: [], searchResults: null });
});

describe("a poll in the list", () => {
  it("is its card, the question in it, with no link previews and no Edit", async () => {
    vi.mocked(api.getMessages).mockResolvedValueOnce({ items: [poll], hasMore: false, cursor: null });
    render(<MessageList />);
    await act(async () => { await useChatStore.getState().selectChannel("ch1"); });

    const row = container.querySelector<HTMLElement>("[data-message-id='p1']")!;
    expect(row.querySelector(".poll .poll-question")?.textContent).toBe("Movie night? https://example.com");
    expect(row.querySelector(".msg-body")).toBeNull();
    expect(row.querySelector(".msg-embeds")).toBeNull();
    expect(api.getLinkPreview).not.toHaveBeenCalled();

    // Your own poll offers no Edit: its text is the question.
    act(() => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })));
    // Each item's text ends with its shortcut hint.
    const items = [...document.querySelectorAll("[role='menuitem']")].map((i) => i.textContent ?? "");
    expect(items.some((i) => i.startsWith("Delete message"))).toBe(true);
    expect(items.some((i) => i.startsWith("Edit"))).toBe(false);
  });

  it("in search results is its question with the poll mark, no card", async () => {
    render(<MessageList />);
    await act(async () => useChatStore.setState({ activeChannelId: "ch1", messagesLoad: "done", searchResults: [poll], searchQuery: "movie" }));
    const row = container.querySelector<HTMLElement>("[data-message-id='p1']")!;
    expect(row.querySelector(".poll")).toBeNull();
    expect(row.querySelector(".msg-body .poll-mark")?.getAttribute("aria-label")).toBe("Poll");
    expect(row.querySelector(".msg-body")?.textContent).toContain("Movie night?");
  });
});
