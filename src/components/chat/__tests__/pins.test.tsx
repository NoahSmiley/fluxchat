import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { Channel, Message } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getMessages: vi.fn(),
  getReactions: vi.fn(async () => []),
  getMessagesBackTo: vi.fn(),
  getPins: vi.fn(),
  searchServerMessages: vi.fn(),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { usePinsStore } from "@/stores/chat/pins.js";
import { ChatHeader } from "@/components/chat/ChatHeader.js";
import { MessageList } from "@/components/chat/MessageList.js";
import { PinsButton } from "@/components/chat/pins/PinsButton.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();
// jsdom lays nothing out and has no CSS.escape: the list finds a jumped-to message's row by its id
// and scrolls it into view.
Element.prototype.scrollTo ??= function scrollTo() {};
Element.prototype.scrollIntoView ??= function scrollIntoView() {};
const globals = globalThis as { CSS?: { escape?: (value: string) => string } };
globals.CSS ??= {};
globals.CSS.escape ??= (value) => value.replace(/["\\]/g, "\\$&");

const general: Channel = {
  id: "ch1", serverId: "s1", name: "general", type: "text", bitrate: null, parentId: null, position: 0, isRoom: false,
  creatorId: null, isLocked: false, createdAt: "2026-01-01",
};
const at = (n: number) => `2026-12-06T09:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000+00:00`;
const message = (n: number, overrides: Partial<Message> = {}): Message => (
  { id: `m${n}`, channelId: "ch1", senderId: "u2", content: `message number ${n}`, createdAt: at(n), ...overrides }
);

const INITIAL = useChatStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(INITIAL, true);
  usePinsStore.setState({ channelId: null, open: false, pins: null, failed: false });
  useAuthStore.setState({ user: { id: "u1", email: "noah@test.com", username: "noah" } });
  useChatStore.setState({
    activeServerId: "s1", activeChannelId: "ch1", channels: [general], messagesLoad: "done",
    servers: [{ id: "s1", name: "flux", ownerId: "u1", createdAt: "", role: "owner" }],
    members: [
      { userId: "u1", serverId: "s1", role: "owner", joinedAt: "", username: "noah", image: null, bannerCss: null },
      { userId: "u2", serverId: "s1", role: "member", joinedAt: "", username: "tim", image: null, bannerCss: null },
    ],
  });
});

describe("the message list's menu", () => {
  it("has Pin message for an admin, which pins over the gateway", async () => {
    useChatStore.setState({ messages: [message(1)] });
    render(<MessageList />);
    await act(async () => {});
    const row = container.querySelector<HTMLElement>('[data-message-id="m1"]')!;
    await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
    const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((el) => el.textContent?.includes("Pin message"))!;
    await act(async () => { item.click(); });
    expect(gateway.send).toHaveBeenCalledWith({ type: "pin_message", messageId: "m1" });
  });

  it("has no pin entry for a member", async () => {
    useChatStore.setState({ messages: [message(1)], servers: [{ id: "s1", name: "flux", ownerId: "u9", createdAt: "", role: "member" }] });
    render(<MessageList />);
    await act(async () => {});
    const row = container.querySelector<HTMLElement>('[data-message-id="m1"]')!;
    await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
    const items = [...document.querySelectorAll("[role=menuitem]")].map((el) => el.textContent);
    expect(items.some((t) => t?.includes("Copy text"))).toBe(true);
    expect(items.some((t) => t?.includes("Pin"))).toBe(false);
  });
});

describe("the pins list", () => {
  const openList = async () => {
    render(<PinsButton channelId="ch1" channelName="general" />);
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Pinned messages"]')!.click(); });
  };

  it("lists the pins as the server sends them, the latest first, and says once when there are none", async () => {
    vi.mocked(api.getPins).mockResolvedValueOnce([message(2, { pinnedAt: at(900), pinnedBy: "u1" }), message(1, { pinnedAt: at(800), pinnedBy: "u1" })]);
    await openList();
    const pins = [...document.querySelectorAll(".pin")].map((el) => el.querySelector(".pin-body")?.textContent);
    expect(pins).toEqual(["message number 2", "message number 1"]);
    expect(document.querySelectorAll('.pin button[aria-label="Unpin"]')).toHaveLength(2);

    await act(async () => usePinsStore.setState({ pins: [] }));
    expect(document.body.textContent!.match(/(no )?pinned messages?[^.]*/gi)).toEqual(["No pinned messages in general"]);
  });

  it("offers Unpin to admins only, and a click on a pin jumps to it", async () => {
    useChatStore.setState({ servers: [{ id: "s1", name: "flux", ownerId: "u9", createdAt: "", role: "member" }] });
    const jump = vi.spyOn(useChatStore.getState(), "jumpToMessage").mockResolvedValue();
    vi.mocked(api.getPins).mockResolvedValueOnce([message(1, { pinnedAt: at(800), pinnedBy: "u9" })]);
    await openList();
    expect(document.querySelector('.pin button[aria-label="Unpin"]')).toBeNull();

    await act(async () => { document.querySelector<HTMLElement>(".pin-body")!.click(); });
    expect(jump).toHaveBeenCalledWith({ channelId: "ch1", messageId: "m1", createdAt: at(1) });
    expect(usePinsStore.getState().open).toBe(false);
  });
});

describe("jumping from a search result", () => {
  it("loads the history back to a result older than what is loaded, leaves the search and flashes it", async () => {
    useChatStore.setState({ messages: [message(50), message(51)], hasMoreMessages: true, messageCursor: at(50) });
    vi.mocked(api.searchServerMessages).mockResolvedValueOnce({ items: [message(3)] });
    vi.mocked(api.getMessagesBackTo).mockResolvedValueOnce({ items: [message(1), message(2), message(3), message(4)], hasMore: false, cursor: at(1) });
    render(<><ChatHeader /><MessageList /></>);
    await act(async () => { await useChatStore.getState().searchMessages("number 3"); });

    const result = container.querySelector<HTMLElement>('[data-message-id="m3"]')!;
    await act(async () => { result.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Jump to message"]')!.click(); });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });

    expect(api.getMessagesBackTo).toHaveBeenCalledWith("ch1", at(50), at(3));
    expect(useChatStore.getState().searchResults).toBeNull();
    expect([...container.querySelectorAll<HTMLElement>("[data-message-id]")].map((el) => el.dataset.messageId)).toEqual(["m1", "m2", "m3", "m4", "m50", "m51"]);
    expect(container.querySelector('[data-message-id="m3"]')!.hasAttribute("data-flash")).toBe(true);
    expect(useChatStore.getState().jumpTarget).toBeNull();
  });
});
