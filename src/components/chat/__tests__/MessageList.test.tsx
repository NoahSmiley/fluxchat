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
// jsdom has no scrolling; search results scroll to their top.
Element.prototype.scrollTo ??= function scrollTo() {};

const general: Channel = {
  id: "ch1", serverId: "s1", name: "general", type: "text", bitrate: null, parentId: null, position: 0, isRoom: false,
  creatorId: null, isLocked: false, createdAt: "2026-01-01",
};
const message = (id: string, senderId: string, content: string): Message => ({
  id, channelId: "ch1", senderId, content, createdAt: "2026-12-06T09:00:00Z",
});

const INITIAL = useChatStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  channelSnapshots.clear();
  useChatStore.setState(INITIAL, true);
  useAuthStore.setState({ user: { id: "u1", email: "noah@test.com", username: "noah" } });
  useChatStore.setState({ activeServerId: "s1", channels: [general] });
});

const text = () => container.textContent ?? "";

describe("MessageList: the first page", () => {
  it("shows nothing about the channel while its first page loads, then the start once the server says there's no history", async () => {
    let answer!: (page: { items: Message[]; hasMore: boolean; cursor: null }) => void;
    vi.mocked(api.getMessages).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    render(<MessageList />);

    await act(async () => { void useChatStore.getState().selectChannel("ch1"); });
    expect(container.querySelector(".msg-start")).toBeNull();
    expect(container.querySelector(".msg-loading[data-first] .ui-spinner")).not.toBeNull();

    await act(async () => answer({ items: [], hasMore: false, cursor: null }));
    expect(container.querySelector(".msg-loading")).toBeNull();
    expect(container.querySelector(".msg-start")).not.toBeNull();
  });

  it("says when the page couldn't load, with a Retry that asks again", async () => {
    vi.mocked(api.getMessages)
      .mockRejectedValueOnce(new Error("database is locked"))
      .mockResolvedValueOnce({ items: [message("m1", "u2", "hello")], hasMore: false, cursor: null });
    render(<MessageList />);

    await act(async () => { await useChatStore.getState().selectChannel("ch1"); });
    expect(container.querySelector(".msg-start")).toBeNull();
    expect(text()).toContain("Couldn't load messages.");

    const retry = [...container.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
    await act(async () => { retry.click(); });
    expect(api.getMessages).toHaveBeenCalledTimes(2);
    expect(text()).not.toContain("Couldn't load messages.");
    expect(container.querySelector('[data-message-id="m1"]')).not.toBeNull();
  });
});

describe("MessageList: deleting", () => {
  const server = (role: "owner" | "admin" | "member") => ({ id: "s1", name: "flux", ownerId: "u0", createdAt: "2026-01-01", role });
  const menuItems = () => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? "");
  async function rightClick(id: string) {
    const row = container.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
    await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
  }
  async function deleteFromMenu() {
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.includes("Delete message"))!;
    await act(async () => { item.click(); });
  }

  beforeEach(() => {
    useChatStore.setState({
      activeChannelId: "ch1", messagesLoad: "done",
      members: [{ userId: "u2", serverId: "s1", role: "member", joinedAt: "", username: "jordan", image: null, bannerCss: null }],
      messages: [message("m1", "u2", "can confirm"), message("m2", "u1", "mine")],
    });
  });

  it("offers an admin Delete on someone else's message, and says whose it is", async () => {
    useChatStore.setState({ servers: [server("admin")] });
    render(<MessageList />);
    await rightClick("m1");
    expect(menuItems().some((label) => label.includes("Delete message"))).toBe(true);

    await deleteFromMenu();
    expect(document.querySelector(".ui-dialog-title")?.textContent).toBe("Delete jordan's message");
    const confirm = [...document.querySelectorAll<HTMLElement>(".ui-dialog-footer button")].find((b) => b.textContent === "Delete")!;
    await act(async () => { confirm.click(); });
    const { gateway } = await import("@/lib/ws.js");
    expect(gateway.send).toHaveBeenCalledWith({ type: "delete_message", messageId: "m1" });
  });

  it("keeps a member to their own messages, which need no name", async () => {
    useChatStore.setState({ servers: [server("member")] });
    render(<MessageList />);
    await rightClick("m1");
    expect(menuItems().some((label) => label.includes("Delete message"))).toBe(false);

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await rightClick("m2");
    await deleteFromMenu();
    expect(document.querySelector(".ui-dialog-title")?.textContent).toBe("Delete message");
  });

  it("leaves search results as they were: an admin deletes only their own there", async () => {
    useChatStore.setState({ servers: [server("owner")], searchQuery: "can", searchResults: [message("m1", "u2", "can confirm")] });
    render(<MessageList />);
    await rightClick("m1");
    expect(menuItems().some((label) => label.includes("Delete message"))).toBe(false);
  });
});

describe("MessageList: mentions", () => {
  it("marks messages that mention you, but not your own @here or @everyone", async () => {
    useChatStore.setState({
      activeChannelId: "ch1", messagesLoad: "done",
      messages: [message("m1", "u2", "@here standup in 5"), message("m2", "u1", "@everyone maintenance tonight"), message("m3", "u2", "@noah look")],
    });
    render(<MessageList />);
    await act(async () => {});

    const marked = [...container.querySelectorAll<HTMLElement>("[data-message-id][data-mention]")].map((row) => row.dataset.messageId);
    expect(marked).toEqual(["m1", "m3"]);
  });
});

describe("MessageList: links", () => {
  it("asks the server about a channel message's link it hasn't unfurled yet", async () => {
    vi.mocked(api.getLinkPreview).mockResolvedValueOnce({ url: "https://news.example/story", kind: "article", title: "A story" });
    useChatStore.setState({ activeChannelId: "ch1", messagesLoad: "done", messages: [message("m1", "u2", "read https://news.example/story")] });
    render(<MessageList />);
    await act(async () => {});

    expect(vi.mocked(api.getLinkPreview).mock.calls).toEqual([["https://news.example/story"]]);
    expect(container.querySelector(".embed-title")?.textContent).toBe("A story");
  });
});
