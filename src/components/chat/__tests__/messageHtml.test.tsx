import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { Channel, ForwardedMessage, Message } from "@/types/shared.js";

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
import { ForwardFrame } from "@/components/chat/forward/ForwardFrame.js";
import { PollCard } from "@/components/chat/polls/PollCard.js";
import { renderMessage } from "@/components/chat/renderMessage.js";
import { container, render, root, setupRender } from "@/test/render.js";

setupRender();

// jsdom lays nothing out and has no scrolling.
Element.prototype.scrollTo ??= function scrollTo() {};

const ctx = { customEmojis: [], apiBase: "/api", memberNames: new Set(["maya"]) };
const TEXT = "**Saturday** plan: ||the secret map|| and [the notes](https://example.com/notes)";

const general: Channel = {
  id: "ch1", serverId: "s1", name: "general", type: "text", bitrate: null, parentId: null, position: 0, isRoom: false,
  creatorId: null, isLocked: false, createdAt: "2026-01-01",
};

beforeEach(() => {
  vi.clearAllMocks();
  channelSnapshots.clear();
  useAuthStore.setState({ user: { id: "u1", email: "noah@test.com", username: "noah" } });
  useChatStore.setState({ activeServerId: "s1", channels: [general], messages: [], searchResults: null });
});

describe("formatted text outside a row's own body", () => {
  // Drawn again by its parent (a hover does that) with the same text: the text stays the same nodes,
  // or a masked link pressed during the redraw is released on its replacement and never clicks.
  it("keeps a forward's text in place when the frame is drawn again", () => {
    const forward: ForwardedMessage = { messageId: "m0", channelId: "ch1", authorId: "u2", content: TEXT, createdAt: "2026-12-06T09:00:00Z" };
    const body = renderMessage(TEXT, ctx);
    render(<div data-message-id="f1"><ForwardFrame forward={forward} messageId="f1" body={body} compact={false} /></div>);
    const link = container.querySelector("a[data-masked-link]");
    expect(link).not.toBeNull();
    act(() => root.render(<div data-message-id="f1"><ForwardFrame forward={forward} messageId="f1" body={{ ...body }} compact={false} /></div>));
    expect(container.querySelector("a[data-masked-link]")).toBe(link);
  });

  it("keeps a poll's question in place when the card is drawn again", () => {
    const poll = { question: TEXT, answers: ["Friday", "Saturday"], multi: false, endsAt: "2099-01-01T00:00:00Z", ended: false, voterCount: 0 };
    const html = renderMessage(TEXT, ctx).html;
    render(<PollCard messageId="p1" poll={poll} questionHtml={html} own={false} />);
    const link = container.querySelector(".poll-question a[data-masked-link]");
    expect(link).not.toBeNull();
    act(() => root.render(<PollCard messageId="p1" poll={{ ...poll }} questionHtml={html} own={false} />));
    expect(container.querySelector(".poll-question a[data-masked-link]")).toBe(link);
  });
});

describe("the pin mark", () => {
  it("shows on a pinned poll, in its footer, and beside a pinned sticker", async () => {
    const pinned = { pinnedAt: "2026-12-06T10:00:00Z", pinnedBy: "u1" };
    const poll: Message = {
      id: "p1", channelId: "ch1", senderId: "u2", content: "Movie night?", createdAt: "2026-12-06T09:00:00Z", ...pinned,
      poll: { question: "Movie night?", answers: ["Friday", "Saturday"], multi: false, endsAt: "2099-01-01T00:00:00Z", ended: false, voterCount: 0 },
    };
    const sticker: Message = { id: "s1", channelId: "ch1", senderId: "u2", content: "<sticker:abc>", createdAt: "2026-12-06T09:01:00Z", ...pinned };
    vi.mocked(api.getMessages).mockResolvedValueOnce({ items: [poll, sticker], hasMore: false, cursor: null });
    render(<MessageList />);
    await act(async () => { await useChatStore.getState().selectChannel("ch1"); });

    const pollRow = container.querySelector<HTMLElement>("[data-message-id='p1']")!;
    expect(pollRow.querySelector(".poll-footer .msg-pinned")).not.toBeNull();
    const stickerRow = container.querySelector<HTMLElement>("[data-message-id='s1']")!;
    expect(stickerRow.querySelector(".msg-pinned")).not.toBeNull();
  });
});
