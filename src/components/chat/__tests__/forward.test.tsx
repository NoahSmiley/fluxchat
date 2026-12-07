import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { Channel, Message } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getMessages: vi.fn(),
  getReactions: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import { gateway } from "@/lib/ws.js";
import type { MenuEntry } from "@/components/ui/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { messageMenuEntries, type MessageCapabilities } from "@/components/chat/messageActions.js";
import { MessageList } from "@/components/chat/MessageList.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const channel = (id: string, name: string, type: Channel["type"] = "text"): Channel => ({
  id, serverId: "s1", name, type, bitrate: null, parentId: null, position: 0, isRoom: false, creatorId: null, isLocked: false, createdAt: "",
});
const INITIAL = useChatStore.getState();

/** tim's forward into #general of noah's message in #plans, with a photo. */
const forwarded: Message = {
  id: "f1", channelId: "general", senderId: "u2", createdAt: "2026-12-06T10:00:00.000+00:00",
  content: "@\u2060tim **look** at this",
  attachments: [{ id: "copy1", filename: "plan.png", contentType: "image/png", size: 3 }],
  forward: {
    messageId: "m1", channelId: "plans", authorId: "u1", content: "@tim **look** at this",
    createdAt: "2026-12-05T09:30:00.000+00:00", editedAt: "2026-12-05T09:31:00.000+00:00",
    attachments: [{ id: "copy1", filename: "plan.png", contentType: "image/png", size: 3 }],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(INITIAL, true);
  useAuthStore.setState({ user: { id: "u2", email: "tim@test.com", username: "tim" } });
  useChatStore.setState({
    activeServerId: "s1", activeChannelId: "general", messagesLoad: "done",
    channels: [channel("general", "general"), channel("plans", "plans"), channel("lounge", "Lounge", "voice")],
    servers: [{ id: "s1", name: "flux", ownerId: "u1", createdAt: "", role: "member" }],
    members: [
      { userId: "u1", serverId: "s1", role: "owner", joinedAt: "", username: "noah", image: null, bannerCss: null },
      { userId: "u2", serverId: "s1", role: "member", joinedAt: "", username: "tim", image: null, bannerCss: null },
    ],
    messages: [forwarded],
  });
});

const row = () => container.querySelector<HTMLElement>('[data-message-id="f1"]')!;

describe("a forwarded message", () => {
  it("shows the snapshot as the original had it, not its content, and mentions no one", async () => {
    render(<MessageList />);
    await act(async () => {});

    const frame = row().querySelector(".msg-forward")!;
    expect(frame.querySelector(".msg-forward-label")!.textContent).toBe("Forwarded");
    // The renderer's output for the original's text: @tim as a mention pill.
    expect(frame.querySelector(".mention")!.textContent).toBe("@tim");
    expect(frame.querySelector(".msg-body")!.textContent).not.toContain("\u2060");
    expect(frame.querySelector(".msg-edited")).not.toBeNull();
    expect(frame.querySelector('img[alt="plan.png"]')).not.toBeNull();
    expect(frame.querySelector(".msg-forward-source")!.textContent).toMatch(/^noah in plans · /);
    // tim is mentioned in the original, but a forward mentions no one: no bar, no own-mention pill.
    expect(row().hasAttribute("data-mention")).toBe(false);
    expect(frame.querySelector(".mention[data-self]")).toBeNull();
    // Its files show once, in the frame.
    expect(row().querySelectorAll('img[alt="plan.png"]')).toHaveLength(1);
  });

  it("jumps to the original from the line saying where it came from", async () => {
    const jump = vi.spyOn(useChatStore.getState(), "jumpToMessage").mockResolvedValue();
    render(<MessageList />);
    await act(async () => {});

    await act(async () => { row().querySelector<HTMLButtonElement>(".msg-forward-source")!.click(); });
    expect(jump).toHaveBeenCalledWith({ channelId: "plans", messageId: "m1", createdAt: "2026-12-05T09:30:00.000+00:00" });
  });
});

describe("Forward in the message menu", () => {
  const labels = (entries: MenuEntry[]) => entries.map((e) => ("label" in e ? e.label : "—"));
  const caps: MessageCapabilities = { canReact: true, canReply: true, canEdit: false, canDelete: false, hasText: true, canForward: true };

  it("is there with its handler, beside the toolbar too, and not without one (DMs)", () => {
    const on = { reply: vi.fn(), copyText: vi.fn(), react: vi.fn(), forward: vi.fn() };
    expect(labels(messageMenuEntries(caps, on))).toEqual(["Add reaction", "Reply", "Forward", "—", "Copy text"]);
    expect(labels(messageMenuEntries(caps, on, { besideToolbar: true }))).toEqual(["Forward", "—", "Copy text"]);
    expect(labels(messageMenuEntries(caps, { reply: vi.fn(), copyText: vi.fn() }))).toEqual(["Reply", "—", "Copy text"]);
  });

  it("opens the dialog: the server's text channels, one chosen, then the forward and the note go out", async () => {
    render(<MessageList />);
    await act(async () => {});
    await act(async () => { row().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
    const items = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
    // Your own forward can't be edited.
    expect(items.map((el) => el.textContent)).not.toContain("Edit message");
    await act(async () => { items.find((el) => el.textContent?.includes("Forward"))!.click(); });

    const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
    const choices = [...dialog.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(choices.map((c) => c.closest("label")!.textContent)).toEqual(["general", "plans"]);
    const forwardButton = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Forward")!;
    expect(forwardButton.disabled).toBe(true);

    await act(async () => { choices[1].click(); });
    const note = dialog.querySelector<HTMLInputElement>('input[aria-label="Add a message"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note, "for the plan");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { forwardButton.click(); });

    expect(vi.mocked(gateway.send).mock.calls.map(([event]) => event)).toEqual([
      { type: "forward_message", messageId: "f1", channelId: "plans" },
      { type: "send_message", channelId: "plans", content: "for the plan" },
    ]);
  });
});
