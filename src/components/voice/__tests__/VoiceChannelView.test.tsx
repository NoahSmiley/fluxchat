import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Room } from "livekit-client";
import type { Channel } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", () => ({
  getListeningSession: vi.fn(async () => ({ session: null, queue: [] })),
  getSoundboardSounds: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { VoiceChannelView } from "../VoiceChannelView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const channel = { id: "vc", serverId: "srv", name: "Lounge", type: "voice", bitrate: null, isRoom: false } as Channel;
const voiceInitial = useVoiceStore.getState();
const spotifyInitial = useSpotifyStore.getState();

let container: HTMLDivElement;
let root: Root;

const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(label) || b.title === label)!;

function connect() {
  useVoiceStore.setState({
    connectedChannelId: "vc",
    room: { localParticipant: { identity: "me" } } as unknown as Room,
    participants: [
      { userId: "me", username: "Me", isMuted: false, isDeafened: false },
      { userId: "bob", username: "Bob", isMuted: true, isDeafened: false },
    ],
    channelParticipants: { vc: [{ userId: "me", username: "Me" }, { userId: "carol", username: "Carol" }] },
  });
}

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useSpotifyStore.setState(spotifyInitial, true);
  useChatStore.setState({ channels: [channel], activeChannelId: "vc", activeServerId: "srv", members: [] });
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

describe("VoiceChannelView", () => {
  it("offers to join when not connected", async () => {
    const joinVoiceChannel = vi.fn(async () => {});
    useVoiceStore.setState({ joinVoiceChannel });
    await act(async () => root.render(<VoiceChannelView />));

    expect(text()).toContain("Lounge");
    expect(container.querySelector(".voice-channel-tabs")).toBeNull();
    act(() => button("Join Voice").click());
    expect(joinVoiceChannel).toHaveBeenCalledWith("vc");
  });

  it("shows the connection error and progress", async () => {
    useVoiceStore.setState({ connecting: true, connectionError: "Permission denied" });
    await act(async () => root.render(<VoiceChannelView />));

    expect(text()).toContain("Permission denied");
    expect(text()).toContain("Connecting...");
  });

  it("lists LiveKit participants and users still connecting", async () => {
    connect();
    await act(async () => root.render(<VoiceChannelView />));

    const names = [...container.querySelectorAll(".voice-tile-name")].map((el) => el.textContent);
    expect(names).toEqual(["Me", "Bob", "Carol"]);
    // Everyone but us gets a volume slider.
    expect(container.querySelectorAll(".voice-tile-volume")).toHaveLength(2);
  });

  it("switches between the voice, streams, music and sounds tabs", async () => {
    connect();
    await act(async () => root.render(<VoiceChannelView />));

    await act(async () => button("Streams").click());
    expect(text()).toContain("No Active Streams");
    await act(async () => button("Music").click());
    expect(container.querySelector(".music-panel")).not.toBeNull();
    await act(async () => button("Sounds").click());
    expect(container.querySelector(".soundboard-panel")).not.toBeNull();
  });

  it("wires the controls bar to the store", async () => {
    connect();
    const toggleMute = vi.fn();
    const leaveVoiceChannel = vi.fn();
    useVoiceStore.setState({ toggleMute, leaveVoiceChannel });
    await act(async () => root.render(<VoiceChannelView />));

    act(() => button("Mute").click());
    act(() => button("Disconnect").click());
    expect(toggleMute).toHaveBeenCalled();
    expect(leaveVoiceChannel).toHaveBeenCalled();
  });
});
