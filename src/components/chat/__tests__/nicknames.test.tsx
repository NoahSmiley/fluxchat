import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { Channel, MemberWithUser, Message } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getMessages: vi.fn(),
  getReactions: vi.fn(async () => []),
  getLinkPreview: vi.fn(async () => null),
  getDMChannels: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { channelSnapshots } from "@/stores/chat/store.js";
import { useDMStore } from "@/stores/dm/store.js";
import { useUIStore } from "@/stores/ui.js";
import { MessageList } from "@/components/chat/MessageList.js";
import { MessageInput } from "@/components/chat/MessageInput.js";
import { Composer, type Mentionable } from "@/components/chat/Composer.js";
import { ServerSidebar } from "@/components/sidebar/ServerSidebar.js";
import { StageFace } from "@/components/voice/StageFace.js";
import { VoiceUserRow } from "@/components/voice/VoiceUserRow.js";
import { MusicQueue } from "@/components/music/MusicQueue.js";
import { useMusicStore } from "@/stores/music/index.js";
import { ProfileCardHost } from "@/components/profile/ProfileCardHost.js";
import { HOVER_OPEN_MS, closeProfileCard, useProfileCard } from "@/components/profile/cardStore.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();
Element.prototype.scrollTo ??= function scrollTo() {};
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

const general: Channel = {
  id: "ch1", serverId: "s1", name: "general", type: "text", bitrate: null, parentId: null, position: 0, isRoom: false,
  creatorId: null, isLocked: false, createdAt: "2026-01-01",
};
const member = (userId: string, username: string, nickname?: string): MemberWithUser => ({
  userId, serverId: "s1", role: "member", joinedAt: "2026-12-01T10:00:00Z", username, image: null, bannerCss: null, nickname,
});
const message = (id: string, senderId: string, content: string): Message => ({
  id, channelId: "ch1", senderId, content, createdAt: "2026-12-06T09:00:00Z",
});
const MEMBERS = [member("u1", "noah"), member("u2", "tim", "Tim the Builder"), member("u3", "maya", "Maya R."), member("u4", "abe")];

const INITIAL = useChatStore.getState();
const card = () => document.querySelector(".profile-card");

beforeEach(() => {
  vi.clearAllMocks();
  channelSnapshots.clear();
  useChatStore.setState(INITIAL, true);
  useAuthStore.setState({ user: { id: "u1", email: "noah@test.com", username: "noah" } });
  useChatStore.setState({
    servers: [{ id: "s1", name: "flux", ownerId: "u1", createdAt: "", role: "owner" }],
    activeServerId: "s1", activeChannelId: "ch1", channels: [general], members: MEMBERS, messagesLoad: "done",
  });
  useDMStore.setState({ showingDMs: false });
  useUIStore.setState({ sidebarPosition: "left" });
});
afterEach(() => act(() => closeProfileCard()));

describe("a server's messages", () => {
  it("name their authors, reply quotes and mentions by nickname, and still mention the username", () => {
    useChatStore.setState({
      messages: [
        message("m1", "u2", "@maya can you check the DMG? @noah fyi"),
        message("m2", "u3", "> @tim: @maya can you check the DMG?\nOn it."),
      ],
    });
    render(<MessageList />);
    const authors = [...container.querySelectorAll(".msg-author")].map((el) => el.textContent);
    expect(authors).toEqual(["Tim the Builder", "Maya R."]);
    const pills = [...container.querySelectorAll(".mention")].map((el) => [el.textContent, el.getAttribute("data-username")]);
    expect(pills).toEqual([["@Maya R.", "maya"], ["@noah", null]]);
    expect(container.querySelector(".msg-reply-author")?.textContent).toBe("Tim the Builder");
    expect(container.querySelector(".msg-reply-text")?.textContent).toBe("@Maya R. can you check the DMG?");
    // The mention of you still marks the message.
    expect(container.querySelector('[data-message-id="m1"]')!.hasAttribute("data-mention")).toBe(true);
  });

  it("open the author's card from their avatar or name, and the mentioned person's from a mention", () => {
    useChatStore.setState({ messages: [message("m1", "u2", "ask @maya")] });
    render(<><MessageList /><ProfileCardHost /></>);
    act(() => container.querySelector<HTMLElement>(".msg-avatar")!.click());
    expect(card()?.querySelector(".profile-card-name")?.textContent).toBe("Tim the Builder");
    act(() => closeProfileCard());
    act(() => container.querySelector<HTMLElement>("button.msg-author")!.click());
    expect(useProfileCard.getState().open?.userId).toBe("u2");
    act(() => closeProfileCard());
    act(() => container.querySelector<HTMLElement>(".mention")!.click());
    expect(card()?.querySelector(".profile-card-name")?.textContent).toBe("Maya R.");
    expect(card()?.querySelector(".profile-card-username")?.textContent).toBe("maya");
  });
});

describe("the composer", () => {
  it("says who is typing by their nickname", () => {
    useChatStore.setState({ typingUsers: { ch1: new Set(["u2", "u4"]) } });
    render(<MessageInput />);
    expect(container.querySelector(".typing-text")?.textContent).toBe("Tim the Builder and abe are typing");
  });

  it("suggests people by nickname or username, shows both, and mentions the username", () => {
    const people: Mentionable[] = MEMBERS.slice(1).map((m) => ({ userId: m.userId, username: m.username, nickname: m.nickname ?? undefined }));
    render(<Composer draftKey="nick" placeholder="Message general" onSend={() => true} memberNames={new Set()} mentionables={people} />);
    const field = container.querySelector<HTMLElement>(".composer-field")!;
    const type = (text: string) => act(() => {
      field.textContent = text;
      field.focus();
      document.getSelection()!.collapse(field.firstChild, text.length);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const rows = () => [...document.querySelectorAll(".suggest-row .suggest-text")].map((el) => el.textContent);

    type("@build");
    expect(rows()).toEqual(["Tim the Buildertim"]);
    expect(document.querySelector(".suggest-username")?.textContent).toBe("tim");
    type("@ma");
    expect(rows()).toEqual(["Maya R.maya"]);
    act(() => document.querySelector<HTMLElement>(".suggest-row")!.click());
    expect(field.textContent).toBe("@maya ");
  });
});

describe("the rail", () => {
  it("lists and names people by nickname, and a click opens the conversation rather than their card", () => {
    useChatStore.setState({ onlineUsers: new Set(["u1", "u2", "u3", "u4"]), userStatuses: { u1: "online", u2: "online", u3: "online", u4: "online" } });
    const openDM = vi.fn(async () => {});
    const showDMs = vi.fn();
    useDMStore.setState({ openDM, showDMs } as never);
    render(<><ServerSidebar /><ProfileCardHost /></>);
    const names = [...container.querySelectorAll(".rail-member")].map((el) => el.getAttribute("aria-label")!.split(",")[0]);
    expect(names).toEqual(["noah (you)", "abe", "Maya R.", "Tim the Builder"]);
    act(() => container.querySelector<HTMLElement>('.rail-member[aria-label^="Maya R."]')!.click());
    expect(showDMs).toHaveBeenCalledTimes(1);
    expect(openDM).toHaveBeenCalledWith("u3");
    expect(card()).toBeFalsy();
  });

  it("shows their card on hover", () => {
    vi.useFakeTimers();
    try {
      render(<><ServerSidebar /><ProfileCardHost /></>);
      const maya = container.querySelector<HTMLElement>('.rail-member[aria-label^="Maya R."]')!;
      act(() => { maya.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
      act(() => vi.advanceTimersByTime(HOVER_OPEN_MS + 10));
      expect(card()?.querySelector(".profile-card-name")?.textContent).toBe("Maya R.");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("calls and rooms", () => {
  it("call faces and room rows name people by nickname, and open their card", () => {
    render(
      <>
        <StageFace userId="u2" username="tim" image={null} isSelf={false} isMuted={false} isDeafened={false} connecting={false} streaming={false} volume={1} onVolumeChange={() => {}} size={80} />
        <VoiceUserRow userId="u3" username="maya" member={MEMBERS[2]} live={false} roomId="r1" />
        <ProfileCardHost />
      </>,
    );
    expect(container.querySelector(".call-face-name")?.textContent).toBe("Tim the Builder");
    expect(container.querySelector(".call-face-button")?.getAttribute("aria-label")).toBe("Volume for Tim the Builder");
    expect(container.querySelector(".voice-user-name")?.textContent).toBe("Maya R.");
    act(() => container.querySelector<HTMLElement>(".call-face-name")!.click());
    expect(card()?.querySelector(".profile-card-name")?.textContent).toBe("Tim the Builder");
    act(() => container.querySelector<HTMLElement>(".voice-user-name")!.click());
    expect(card()?.querySelector(".profile-card-name")?.textContent).toBe("Maya R.");
    // Someone the server doesn't list keeps the name the call gave.
    act(() => useChatStore.setState({ members: [] }));
    expect(container.querySelector(".call-face-name")?.textContent).toBe("tim");
  });

  it("room music says who added a track by their nickname", () => {
    useMusicStore.setState({
      room: { queue: [{ id: "e1", source: "library", sourceId: "x", title: "Song", artist: "Band", durationMs: 1000, addedBy: "u2", addedByName: "tim" }] },
    } as never);
    render(<MusicQueue hasTrack />);
    expect(container.querySelector(".music-row-detail")?.textContent).toBe("Band · added by Tim the Builder");
    useMusicStore.setState({ room: null } as never);
  });
});
