import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { Channel, Message, Thread } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getMessages: vi.fn(async () => ({ items: [], hasMore: false, cursor: null, reactions: [] })),
  getReactions: vi.fn(async () => []),
  getLinkPreview: vi.fn(async () => null),
  getThreads: vi.fn(async () => ({ items: [], hasMore: false, cursor: null })),
  getThread: vi.fn(),
  createThread: vi.fn(),
  followThread: vi.fn(async () => undefined),
  unfollowThread: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useThreadStore } from "@/stores/chat/threads.js";
import { ChannelTree } from "@/components/sidebar/ChannelTree.js";
import { ChatView } from "@/components/chat/ChatView.js";
import { useChatUi } from "@/components/chat/chatUiStore.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const channel = (id: string, overrides: Partial<Channel> = {}): Channel => ({
  id, serverId: "s1", name: id, type: "text", bitrate: null, parentId: null, position: 0, isRoom: false, creatorId: null,
  isLocked: false, createdAt: "2026-01-01", ...overrides,
});
const thread = (id: string, overrides: Partial<Thread> = {}): Thread => ({
  id, serverId: "s1", parentChannelId: "general", name: id, starterMessageId: null, creatorId: "u2", createdAt: "2026-12-07T09:00:00Z",
  lastMessageAt: "2026-12-07T09:00:00Z", messageCount: 0, archived: false, archivedAt: null, ...overrides,
});
const message = (id: string, channelId: string, senderId: string, content: string): Message => ({
  id, channelId, senderId, content, createdAt: "2026-12-07T09:00:00Z",
});
const TIM = { userId: "u2", serverId: "s1", role: "member" as const, joinedAt: "", username: "tim", image: null, bannerCss: null };

const CHAT = useChatStore.getState();
const THREADS = useThreadStore.getState();

beforeEach(async () => {
  vi.clearAllMocks();
  useChatStore.setState(CHAT, true);
  useThreadStore.setState(THREADS, true);
  useAuthStore.setState({ user: { id: "u1", email: "alice@test.com", username: "alice" } });
  useChatStore.setState({ activeServerId: "s1", channels: [channel("general"), channel("random")], members: [TIM] });
  // Opening the server asks for its threads (none here).
  await vi.waitFor(() => expect(api.getThreads).toHaveBeenCalled());
});
afterEach(() => vi.restoreAllMocks());

const text = () => document.body.textContent ?? "";

describe("the sidebar", () => {
  it("lists each channel's active threads under it, with their marks, and opens one beside its channel", async () => {
    useThreadStore.setState({
      threads: {
        t2: thread("t2", { name: "stutter", createdAt: "2026-12-07T09:00:00Z" }),
        t1: thread("t1", { name: "plans", createdAt: "2026-12-07T08:00:00Z" }),
        t3: thread("t3", { name: "old news", archived: true, archivedAt: "2026-12-07T10:00:00Z" }),
        t4: thread("t4", { name: "elsewhere", parentChannelId: "random" }),
      },
    });
    useChatStore.setState({ unreadChannels: new Set(["t2"]), mentionCounts: { t1: 2 } });
    render(<ChannelTree serverId="s1" isOwnerOrAdmin={false} collapsed={new Set()} onToggleCollapse={() => {}} onOverlay={() => {}} />);

    const rows = (channelName: string) => [...container.querySelectorAll(`[aria-label="Threads in ${channelName}"] .thread-row`)];
    expect(rows("general").map((r) => r.textContent)).toEqual(["plans2", "stutter"]);
    expect(rows("random").map((r) => r.textContent)).toEqual(["elsewhere"]);
    const [plans, stutter] = rows("general") as HTMLElement[];
    expect(stutter.hasAttribute("data-unread")).toBe(true);
    expect(plans.hasAttribute("data-unread")).toBe(false);
    expect(plans.querySelector(".ui-badge")?.textContent).toBe("2");
    // Under its channel's row, in its slot.
    expect(plans.closest(".channel-slot")?.querySelector(".channel-row")?.textContent).toContain("general");

    await act(async () => (stutter.querySelector("button") as HTMLButtonElement).click());
    expect(useThreadStore.getState().panel).toEqual({ threadId: "t2" });
    expect(useChatStore.getState()).toMatchObject({ activeChannelId: "general", unreadChannels: new Set() });
    expect(stutter.hasAttribute("data-active")).toBe(true);
    expect(stutter.hasAttribute("data-unread")).toBe(false);
  });
});

describe("the panel", () => {
  beforeEach(() => {
    // Wide enough for the thread beside the channel.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  });

  it("shows a thread beside its channel: its name, where it is, the message it started from, its own messages and composer", async () => {
    const starter = message("m1", "general", "u2", "anyone up for friday?");
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [{ ...starter, thread: thread("t1", { name: "friday", starterMessageId: "m1", messageCount: 1 }) }] });
    useThreadStore.setState({ threads: { t1: thread("t1", { name: "friday", starterMessageId: "m1", messageCount: 1 }) } });
    vi.mocked(api.getMessages).mockImplementation(async (id) => ({
      items: id === "t1" ? [message("r1", "t1", "u2", "I'm in after 8")] : [], hasMore: false, cursor: null, reactions: [],
    }));
    vi.mocked(api.getThread).mockResolvedValue({ ...thread("t1", { name: "friday", starterMessageId: "m1" }), following: false, starterMessage: starter });
    render(<ChatView />);

    // The line under the message it started from opens it.
    const line = container.querySelector<HTMLButtonElement>('[data-message-id="m1"] .thread-line')!;
    expect(line.querySelector(".thread-line-name")?.textContent).toBe("friday");
    expect(line.querySelector(".thread-line-count")?.textContent).toBe("1 message");
    await act(async () => line.click());

    const panel = container.querySelector(".thread-panel")!;
    expect(container.querySelector(".chat-split")?.getAttribute("data-thread")).toBe("beside");
    expect(panel.querySelector(".conv-header-title")?.textContent).toBe("friday");
    expect(panel.querySelector(".thread-header-where")?.textContent).toBe("in general");
    await vi.waitFor(() => expect(panel.querySelector('[data-message-id="r1"]')).not.toBeNull());
    // The message it started from sits at its top, above its own.
    const rows = [...panel.querySelectorAll("[data-message-id]")].map((r) => r.getAttribute("data-message-id"));
    expect(rows).toEqual(["m1", "r1"]);
    expect(panel.querySelector(".thread-starter")?.textContent).toContain("anyone up for friday?");

    // Follow, then write in it: the message goes to the thread.
    const follow = [...panel.querySelectorAll("button")].find((b) => b.textContent === "Follow")!;
    await act(async () => follow.click());
    expect(api.followThread).toHaveBeenCalledWith("t1");
    expect([...panel.querySelectorAll("button")].some((b) => b.textContent === "Unfollow")).toBe(true);

    const field = panel.querySelector<HTMLElement>(".composer-field")!;
    expect(field.getAttribute("aria-label")).toBe("Message friday");
    await act(async () => {
      field.textContent = "see you there";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(vi.mocked(gateway.send).mock.calls.map(([e]) => e)).toContainEqual({ type: "send_message", channelId: "t1", content: "see you there" });

    // Close: the channel has the room again.
    await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Close thread"]')!.click());
    expect(container.querySelector(".thread-panel")).toBeNull();
  });

  it("in a narrow window takes the channel's place, with a way back", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(640);
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [] });
    useThreadStore.setState({ threads: { t1: thread("t1", { name: "friday" }) }, panel: { threadId: "t1" }, messagesLoad: "done" });
    render(<ChatView />);

    const split = container.querySelector(".chat-split")!;
    expect(split.getAttribute("data-thread")).toBe("over");
    expect(split.querySelector(":scope > .chat-view:not(.thread-panel)")?.hasAttribute("inert")).toBe(true);
    expect(split.querySelector('[aria-label="Close thread"]')).toBeNull();
    await act(async () => split.querySelector<HTMLButtonElement>('[aria-label="Back to general"]')!.click());
    expect(useThreadStore.getState().panel).toBeNull();
  });

  it("starts a thread from the hover toolbar, beside Reply, and opens the one a message started", async () => {
    const asked = message("m1", "general", "u2", "anyone up for friday?");
    const started = { ...message("m2", "general", "u2", "ranked at 9"), thread: thread("t1", { name: "ranked", starterMessageId: "m2", messageCount: 2 }) };
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [asked, started] });
    useThreadStore.setState({ threads: { t1: started.thread } });
    render(<ChatView />);

    const hover = async (id: string) => act(async () => {
      container.querySelector(`[data-message-id="${id}"]`)!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await hover("m1");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-message-id="m1"] .msg-toolbar button')].map((b) => b.getAttribute("aria-label"));
    expect(buttons).toEqual(["Add reaction", "Reply", "Create thread", "More"]);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-message-id="m1"] [aria-label="Create thread"]')!.click());
    expect(useThreadStore.getState().panel).toMatchObject({ from: { id: "m1" } });

    await hover("m2");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-message-id="m2"] [aria-label="Open thread"]')!.click());
    expect(useThreadStore.getState().panel).toEqual({ threadId: "t1" });
  });

  it("starts a thread with T on a message focused from the keyboard", async () => {
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [message("m1", "general", "u2", "anyone up for friday?")] });
    render(<ChatView />);
    const row = container.querySelector<HTMLElement>('[data-message-id="m1"]')!;
    // A message reached with the arrow keys: the shortcuts are for keyboard focus only.
    const original = Element.prototype.matches;
    const matches = vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible" ? this === row : original.call(this, selector);
    });
    await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true })));
    matches.mockRestore();
    expect(useThreadStore.getState().panel).toMatchObject({ from: { id: "m1" } });
  });

  it("follows and unfollows a thread from its starter message's menu", async () => {
    const started = { ...message("m2", "general", "u2", "ranked at 9"), thread: thread("t1", { name: "ranked", starterMessageId: "m2", messageCount: 2 }) };
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [started] });
    useThreadStore.setState({ threads: { t1: started.thread }, following: {} });
    render(<ChatView />);

    const menu = async () => {
      await act(async () => container.querySelector('[data-message-id="m2"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })));
      return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    };
    const follow = (await menu()).find((i) => i.textContent?.includes("Follow thread"))!;
    await act(async () => follow.click());
    expect(api.followThread).toHaveBeenCalledWith("t1");
    expect(useThreadStore.getState().following).toEqual({ t1: true });

    const unfollow = (await menu()).find((i) => i.textContent?.includes("Unfollow thread"))!;
    await act(async () => unfollow.click());
    expect(api.unfollowThread).toHaveBeenCalledWith("t1");
    expect(useThreadStore.getState().following).toEqual({});
  });

  it("starts a thread from a channel message's menu, not from a thread's", async () => {
    const starter = message("m1", "general", "u2", "> @maya: when?\nranked at 9, who's in");
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [starter] });
    vi.mocked(api.createThread).mockResolvedValue({ ...thread("t9", { name: "ranked at 9, who's in", starterMessageId: "m1", creatorId: "u1" }), following: true });
    render(<ChatView />);

    const row = container.querySelector<HTMLElement>('[data-message-id="m1"]')!;
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })));
    const create = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.includes("Create thread"))!;
    await act(async () => create.click());

    const panel = container.querySelector(".thread-panel")!;
    expect(panel.querySelector(".conv-header-title")?.textContent).toBe("New thread");
    expect(panel.querySelector<HTMLInputElement>(".thread-new input")?.placeholder).toBe("ranked at 9, who's in");
    const field = panel.querySelector<HTMLElement>(".composer-field")!;
    await act(async () => {
      field.textContent = "I'm in";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(api.createThread).toHaveBeenCalledWith("general", "m1", "ranked at 9, who's in");
    expect(vi.mocked(gateway.send).mock.calls.map(([e]) => e)).toContainEqual({ type: "send_message", channelId: "t9", content: "I'm in" });

    // In the thread, its messages start none.
    useThreadStore.setState({ messages: [message("r1", "t9", "u2", "same")], messagesLoad: "done" });
    await act(async () => {});
    const inThread = panel.querySelector<HTMLElement>('.thread-panel [data-message-id="r1"]')!;
    await act(async () => inThread.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })));
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((i) => i.textContent);
    expect(items.some((t) => t?.includes("Reply"))).toBe(true);
    expect(items.some((t) => t?.includes("thread"))).toBe(false);
    expect(text()).not.toContain("Create thread");
  });
});

describe("Reply in thread", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    useChatUi.setState({ reply: null, replyPing: true, handoff: null });
  });
  const channelField = () => container.querySelector<HTMLElement>(".chat-view:not(.thread-panel) .composer-field")!;
  const threadField = () => container.querySelector<HTMLElement>(".thread-panel .composer-field")!;
  const write = async (field: HTMLElement, value: string) => act(async () => {
    field.textContent = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const replyTo = async (id: string) => {
    await act(async () => container.querySelector(`[data-message-id="${id}"]`)!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    await act(async () => container.querySelector<HTMLButtonElement>(`[data-message-id="${id}"] [aria-label="Reply"]`)!.click());
  };
  const replyInThread = () => [...container.querySelectorAll<HTMLButtonElement>(".composer-reply button")].find((b) => b.textContent === "Reply in thread");

  it("moves the reply you were writing into a new thread from that message, naming its author as the reply would have", async () => {
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [message("m1", "general", "u2", "ranked at 9, who's in")] });
    render(<ChatView />);
    await replyTo("m1");
    await write(channelField(), "I'm in");
    await act(async () => replyInThread()!.click());

    expect(useThreadStore.getState().panel).toMatchObject({ from: { id: "m1" } });
    expect(threadField().textContent).toBe("@tim I'm in");
    expect(channelField().textContent).toBe("");
    expect(useChatUi.getState().reply).toBeNull();
    // The channel's composer has no reply bar any more, and the thread's never offers one.
    expect(replyInThread()).toBeUndefined();
  });

  it("goes to the thread the message already has, without a mention when the reply wouldn't have had one", async () => {
    const started = { ...message("m2", "general", "u2", "anyone up for friday?"), thread: thread("t1", { name: "friday", starterMessageId: "m2", messageCount: 1 }) };
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [started] });
    useThreadStore.setState({ threads: { t1: started.thread } });
    render(<ChatView />);
    await replyTo("m2");
    await act(async () => useChatUi.getState().setReplyPing(false));
    await write(channelField(), "after 8");
    await act(async () => replyInThread()!.click());

    expect(useThreadStore.getState().panel).toEqual({ threadId: "t1" });
    await vi.waitFor(() => expect(threadField().textContent).toBe("after 8"));
  });

  it("isn't offered when replying inside a thread", async () => {
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [] });
    useThreadStore.setState({ threads: { t1: thread("t1", { name: "friday" }) }, panel: { threadId: "t1" }, messagesLoad: "done", messages: [message("r1", "t1", "u2", "hi")] });
    render(<ChatView />);
    await act(async () => container.querySelector(".thread-panel [data-message-id='r1']")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    await act(async () => container.querySelector<HTMLButtonElement>(".thread-panel [data-message-id='r1'] [aria-label='Reply']")!.click());
    expect(container.querySelector(".thread-panel .composer-reply")).not.toBeNull();
    expect(replyInThread()).toBeUndefined();
  });
});

describe("Continue in a thread", () => {
  beforeEach(() => vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000));
  const minutesAgo = (id: string, senderId: string, content: string, minutes: number): Message => ({
    ...message(id, "general", senderId, content), createdAt: new Date(Date.now() - minutes * 60_000).toISOString(),
  });
  const question = "which maps are we banning?";
  const answer = (id: string, minutes: number) => minutesAgo(id, "u1", `> @tim: ${question}\nbreeze`, minutes);
  const nudge = (id: string) => container.querySelector<HTMLButtonElement>(`[data-message-id="${id}"] .thread-nudge`);

  it("shows under a message that took three replies in the last hour, and starts a thread from it", async () => {
    useChatStore.setState({
      activeChannelId: "general", messagesLoad: "done",
      messages: [minutesAgo("m1", "u2", question, 30), answer("r1", 20), answer("r2", 10)],
    });
    render(<ChatView />);
    expect(nudge("m1")).toBeNull();

    // The third reply arrives.
    await act(async () => useChatStore.setState((s) => ({ messages: [...s.messages, answer("r3", 1)] })));
    expect(nudge("m1")?.textContent).toBe("Continue in a thread");
    expect(container.querySelectorAll(".thread-nudge")).toHaveLength(1);
    await act(async () => nudge("m1")!.click());
    expect(useThreadStore.getState().panel).toMatchObject({ from: { id: "m1" } });

    // Once it has a thread, its card takes the nudge's place.
    await act(async () => useChatStore.setState((s) => ({
      messages: s.messages.map((m) => (m.id === "m1" ? { ...m, thread: thread("t1", { name: question, starterMessageId: "m1" }) } : m)),
    })));
    expect(nudge("m1")).toBeNull();
    expect(container.querySelector('[data-message-id="m1"] .thread-line')).not.toBeNull();
  });
});

describe("the header's threads button", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    useChatStore.setState({ activeChannelId: "general", messagesLoad: "done", messages: [] });
  });
  const button = () => container.querySelector<HTMLButtonElement>('.conv-header .ui-icon-btn[aria-label^="Threads"]')!;

  it("says how many of the channel's threads are active, and nothing when none are", async () => {
    useThreadStore.setState({
      threads: {
        t1: thread("t1", { name: "plans" }),
        t2: thread("t2", { name: "stutter" }),
        t3: thread("t3", { name: "old", archived: true }),
        t4: thread("t4", { name: "elsewhere", parentChannelId: "random" }),
      },
    });
    render(<ChatView />);
    expect(button().querySelector(".ui-icon-btn-count")?.textContent).toBe("2");
    expect(button().getAttribute("aria-label")).toBe("Threads, 2");

    await act(async () => useThreadStore.setState({ threads: {} }));
    expect(button().querySelector(".ui-icon-btn-count")).toBeNull();
    expect(button().getAttribute("aria-label")).toBe("Threads");
  });

  it("lists the active ones, and the archived ones behind Archived threads, searched by name", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useThreadStore.setState({ threads: { t1: thread("t1", { name: "plans", messageCount: 2 }) } });
    vi.mocked(api.getThreads).mockImplementation(async (_server, options = {}) => ({
      items: !options.archived ? [] : options.search === "zzz" ? [] : [thread("t9", { name: options.search ? "old ranked" : "old news", archived: true })],
      hasMore: false, cursor: null,
    }));
    render(<ChatView />);
    await act(async () => button().click());

    const popover = () => document.querySelector(".threads-popover")!;
    expect([...popover().querySelectorAll(".threads-list-name")].map((n) => n.textContent)).toEqual(["plans"]);
    // Archived ones aren't asked for until they're wanted.
    expect(api.getThreads).not.toHaveBeenCalledWith("s1", expect.objectContaining({ archived: true }));

    const archived = [...popover().querySelectorAll("button")].find((b) => b.textContent === "Archived threads")!;
    await act(async () => archived.click());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(api.getThreads).toHaveBeenLastCalledWith("s1", { channelId: "general", archived: true, before: undefined, search: undefined });
    expect([...popover().querySelectorAll(".threads-list-name")].map((n) => n.textContent)).toEqual(["old news"]);

    const search = popover().querySelector<HTMLInputElement>('input[aria-label="Search archived threads"]')!;
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => vi.advanceTimersByTimeAsync(300));
    };
    await type("ranked");
    expect(api.getThreads).toHaveBeenLastCalledWith("s1", { channelId: "general", archived: true, before: undefined, search: "ranked" });
    expect([...popover().querySelectorAll(".threads-list-name")].map((n) => n.textContent)).toEqual(["old ranked"]);
    await type("zzz");
    expect(popover().querySelector(".threads-list-empty")?.textContent).toBe("No archived threads match.");

    // Back to the active ones.
    await act(async () => popover().querySelector<HTMLButtonElement>('[aria-label="Back to active threads"]')!.click());
    expect([...popover().querySelectorAll(".threads-list-name")].map((n) => n.textContent)).toEqual(["plans"]);
    vi.useRealTimers();
  });
});

describe("the card under a message that started a thread", () => {
  const MAYA = { ...TIM, userId: "u3", username: "maya" };
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    useChatStore.setState({ members: [TIM, MAYA] });
  });
  const started = (id: string, content: string, t: Partial<Thread>) => ({
    ...message(id, "general", "u2", content), thread: thread(`t-${id}`, { starterMessageId: id, ...t }),
  });
  const card = (id: string) => container.querySelector<HTMLButtonElement>(`[data-message-id="${id}"] .thread-line`)!;

  it("hangs from its message: who wrote in it last, how many and when, and the name only when someone gave one", async () => {
    useChatStore.setState({
      activeChannelId: "general", messagesLoad: "done",
      messages: [
        started("m1", "anyone up for friday?", { name: "friday", messageCount: 4, recentSenderIds: ["u3", "u2", "someone-who-left"] }),
        started("m2", "the soundboard needs a volume per sound", { name: "the soundboard needs a volume per sound", messageCount: 1, recentSenderIds: ["u2"] }),
      ],
    });
    render(<ChatView />);

    // Joined to its message by the spine.
    expect(container.querySelector('[data-message-id="m1"] > .thread-spine')).not.toBeNull();
    expect(card("m1").querySelector(".thread-line-name")?.textContent).toBe("friday");
    expect([...card("m1").querySelectorAll(".thread-people .ui-avatar")].map((a) => a.textContent)).toEqual(["M", "T"]);
    expect(card("m1").querySelector(".thread-line-count")?.textContent).toBe("4 messages");
    // A name that is only the start of the message isn't said again under it.
    expect(card("m2").querySelector(".thread-line-name")).toBeNull();
    expect(card("m2").getAttribute("aria-label")).toBe("Thread the soundboard needs a volume per sound, 1 message");
    expect(card("m2").querySelectorAll(".thread-people .ui-avatar")).toHaveLength(1);
  });

  it("takes the accent once there is something new in it for you, and the active tint while it is open", async () => {
    useChatStore.setState({
      activeChannelId: "general", messagesLoad: "done",
      messages: [started("m1", "one", { name: "a", messageCount: 2 }), started("m2", "two", { name: "b", messageCount: 2 }), started("m3", "three", { name: "c", messageCount: 2 })],
      unreadChannels: new Set(["t-m1"]), mentionCounts: { "t-m2": 1 },
    });
    useThreadStore.setState({
      threads: { "t-m1": thread("t-m1", { name: "a", starterMessageId: "m1" }), "t-m3": thread("t-m3", { name: "c", starterMessageId: "m3" }) },
    });
    render(<ChatView />);
    expect(card("m1").hasAttribute("data-unread")).toBe(true);
    expect(card("m2").hasAttribute("data-unread")).toBe(true);
    expect(card("m3").hasAttribute("data-unread")).toBe(false);

    await act(async () => card("m3").click());
    expect(card("m3").hasAttribute("data-active")).toBe(true);
    await act(async () => card("m1").click());
    // Opening it reads it.
    expect(card("m1").hasAttribute("data-unread")).toBe(false);
    expect(card("m1").hasAttribute("data-active")).toBe(true);
    expect(card("m3").hasAttribute("data-active")).toBe(false);
  });
});
