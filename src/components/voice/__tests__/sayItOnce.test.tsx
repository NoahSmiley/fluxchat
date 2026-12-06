import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import type { Channel, MemberWithUser } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { container, render, setupRender } from "@/test/render.js";
import { ServerSidebar } from "@/components/sidebar/ServerSidebar.js";
import { VoiceStatusBar } from "../VoiceStatusBar.js";

setupRender();

const room = { id: "vc", serverId: "srv", name: "Lounge", type: "voice", bitrate: null, isRoom: true } as Channel;
const general = { id: "general", serverId: "srv", name: "general", type: "text", bitrate: null } as Channel;
const member = (userId: string, username: string) =>
  ({ userId, serverId: "srv", role: "member", joinedAt: "", username, image: null }) as unknown as MemberWithUser;

const voiceInitial = useVoiceStore.getState();
const dmInitial = useDMStore.getState();

/** Opens a view the way the app does: a channel, or the DM list. */
function view(target: "room" | "general" | "dms") {
  act(() => {
    useDMStore.setState({ showingDMs: target === "dms" });
    useChatStore.setState({ activeChannelId: target === "general" ? "general" : "vc" });
  });
}

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useDMStore.setState(dmInitial, true);
  useAuthStore.setState({ user: { id: "me", username: "me" } as never });
  useChatStore.setState({
    channels: [room, general],
    activeServerId: "srv",
    activeChannelId: "general",
    servers: [],
    members: [member("me", "me"), member("bob", "bob"), member("carol", "carol")],
    onlineUsers: new Set(["me", "bob", "carol"]),
  });
  useVoiceStore.setState({
    connectedChannelId: "vc",
    participants: [
      { userId: "me", username: "me", isMuted: false, isDeafened: false },
      { userId: "bob", username: "bob", isMuted: false, isDeafened: false },
    ],
  });
});

describe("in a call, the screen says each thing once", () => {
  it("slides the voice panel away while your room is the open view, and brings it back elsewhere", () => {
    vi.useFakeTimers();
    try {
      render(<VoiceStatusBar />);
      const panel = () => container.querySelector(".voice-panel-slot");
      expect(panel()).not.toBeNull();

      // The call header and controls carry it: the panel leaves (after its slide).
      view("room");
      expect(panel()?.getAttribute("data-state")).toBe("exiting");
      act(() => vi.advanceTimersByTime(1000));
      expect(panel()).toBeNull();

      view("general");
      expect(panel()).not.toBeNull();
      // The DM view shows no call, even with your room still the open channel.
      view("room");
      act(() => vi.advanceTimersByTime(1000));
      view("dms");
      expect(panel()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names your room when the panel comes back in the DM view, which unloads the channels", () => {
    // A room no other test has shown: joined from the room itself, so the panel has been away the whole call.
    const study = { ...room, id: "study", name: "Study" } as Channel;
    useChatStore.setState({ channels: [study, general], activeChannelId: "study" });
    useVoiceStore.setState({ connectedChannelId: "study" });
    render(<VoiceStatusBar />);
    expect(container.querySelector(".voice-panel-slot")).toBeNull();

    act(() => {
      useDMStore.setState({ showingDMs: true });
      useChatStore.setState({ channels: [] });
    });
    expect(container.querySelector(".voice-panel-room")?.textContent).toBe("Study");
  });

  it("rings people in your room on the rail only where no room card shows them", () => {
    render(<ServerSidebar />);
    const ringed = () => [...container.querySelectorAll(".rail-member")]
      .filter((el) => el.querySelector(".ui-avatar-ring"))
      .map((el) => el.getAttribute("aria-label")?.split(",")[0]);

    // Beside the channels, your room's card rings them.
    expect(ringed()).toEqual([]);
    view("dms");
    expect(ringed()).toEqual(["me (you)", "bob"]);
  });
});
