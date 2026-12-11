import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Channel } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", () => ({
  getSoundboardSounds: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { requestCallTab, useCallTabRequest } from "@/stores/voice/call-tab.js";
import { VoiceChannelView } from "../VoiceChannelView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const channel = { id: "vc", serverId: "srv", name: "Lounge", type: "voice", bitrate: null, isRoom: false } as Channel;
const voiceInitial = useVoiceStore.getState();

let container: HTMLDivElement;
let root: Root;

const text = () => container.textContent ?? "";
const tab = () => container.querySelector(".voice-channel-view")?.getAttribute("data-tab");
/** A button by its accessible name (icon buttons) or its text. */
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent === label)!;

function connect() {
  useVoiceStore.setState({
    connectedChannelId: "vc",
    localIdentity: "me",
    participants: [
      { userId: "me", username: "Me", isMuted: false, isDeafened: false },
      { userId: "bob", username: "Bob", isMuted: true, isDeafened: false },
    ],
    channelParticipants: { vc: [{ userId: "me", username: "Me" }, { userId: "carol", username: "Carol" }] },
  });
}

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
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
    expect(text()).toContain("No one is here yet");
    expect(container.querySelector(".call-header")).toBeNull();
    act(() => button("Join").click());
    expect(joinVoiceChannel).toHaveBeenCalledWith("vc");
  });

  it("lists who is in the room on the join card", async () => {
    useVoiceStore.setState({ channelParticipants: { vc: [{ userId: "bob", username: "Bob" }, { userId: "carol", username: "Carol" }] } });
    await act(async () => root.render(<VoiceChannelView />));

    expect(text()).toContain("2 people are here");
    const names = [...container.querySelectorAll(".call-join-person-name")].map((el) => el.textContent);
    expect(names).toEqual(["Bob", "Carol"]);
  });

  it("shows the connection error and progress", async () => {
    useVoiceStore.setState({ connecting: true, connectionError: "Permission denied" });
    await act(async () => root.render(<VoiceChannelView />));

    expect(text()).toContain("Permission denied");
    expect(text()).toContain("Joining");
  });

  it("lists LiveKit participants and users still connecting", async () => {
    connect();
    await act(async () => root.render(<VoiceChannelView />));

    const names = [...container.querySelectorAll(".call-stage .call-face-name")].map((el) => el.textContent);
    expect(names).toEqual(["Me", "Bob", "Carol"]);
    expect(text()).toContain("3 people");
    // Bob is muted; Carol is still connecting.
    expect(container.querySelectorAll('.call-face-state[aria-label="Muted"]')).toHaveLength(1);
    expect(container.querySelectorAll(".call-face[data-connecting]")).toHaveLength(1);
    // Everyone else in the room gets a volume control on their face; people still connecting don't yet.
    expect([...container.querySelectorAll(".call-face-button")].map((b) => b.getAttribute("aria-label")))
      .toEqual(["Me's profile", "Volume for Bob", "Carol's profile"]);
  });

  it("switches between the voice, streams, music and sounds tabs", async () => {
    connect();
    await act(async () => root.render(<VoiceChannelView />));

    await act(async () => button("Streams").click());
    expect(text()).toContain("No one is sharing");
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

  it("shows muted and deafened in danger, not as active", async () => {
    connect();
    useVoiceStore.setState({ isMuted: true, isDeafened: true });
    await act(async () => root.render(<VoiceChannelView />));

    for (const label of ["Unmute", "Undeafen"]) {
      expect(button(label).getAttribute("aria-pressed")).toBe("true");
      expect(button(label).dataset.pressedTone).toBe("danger");
    }
  });

  it("shows a stream on the voice tab, with everyone in a strip under it and no floating copy", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [{ participantId: "bob", identity: "bob", username: "Bob" }] });
    await act(async () => root.render(<VoiceChannelView />));

    expect(tab()).toBe("voice");
    expect(container.querySelector(".call-stage-stream .stream-tile.pinned .stream-tile-label")?.textContent).toBe("Bob");
    expect([...container.querySelectorAll(".call-stage-strip .call-face-name")].map((el) => el.textContent)).toEqual(["Me", "Bob", "Carol"]);
    expect(container.querySelector(".call-stage")).toBeNull();
    expect(container.querySelector(".floating-stream-pip")).toBeNull();
    // The music strip and the controls stay under it.
    expect(container.querySelector(".call-body .call-strips")).not.toBeNull();
    expect(button("Disconnect")).toBeTruthy();

    // Over the music tab it floats, as before.
    await act(async () => button("Music").click());
    expect(container.querySelector(".floating-stream-pip")).not.toBeNull();
  });

  it("puts another sharer's stream on the stage from the screen mark on their face", async () => {
    connect();
    useVoiceStore.setState({
      participants: [...useVoiceStore.getState().participants, { userId: "dan", username: "Dan", isMuted: false, isDeafened: false }],
      screenSharers: [{ participantId: "bob", identity: "bob", username: "Bob" }, { participantId: "dan", identity: "dan", username: "Dan" }],
    });
    await act(async () => root.render(<VoiceChannelView />));
    expect(container.querySelector(".stream-tile.pinned .stream-tile-label")?.textContent).toBe("Bob");

    await act(async () => button("Watch Dan's screen").click());
    expect(useVoiceStore.getState().pinnedScreenShare).toBe("dan");
    expect(tab()).toBe("voice");
    expect(container.querySelector(".stream-tile.pinned .stream-tile-label")?.textContent).toBe("Dan");
  });

  it("brings the first stream to the voice tab, or leaves the streams tab open", async () => {
    connect();
    await act(async () => root.render(<VoiceChannelView />));
    await act(async () => button("Music").click());
    await act(async () => useVoiceStore.setState({ screenSharers: [{ participantId: "bob", identity: "bob", username: "Bob" }] }));
    expect(tab()).toBe("voice");

    await act(async () => useVoiceStore.setState({ screenSharers: [] }));
    await act(async () => button("Streams").click());
    await act(async () => useVoiceStore.setState({ screenSharers: [{ participantId: "bob", identity: "bob", username: "Bob" }] }));
    expect(tab()).toBe("streams");
  });

  it("fills the call view with the stream in theatre mode from the voice tab, and Escape leaves it", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [{ participantId: "bob", identity: "bob", username: "Bob" }] });
    await act(async () => root.render(<VoiceChannelView />));

    await act(async () => button("Theatre mode").click());
    expect(container.querySelector(".voice-channel-view")?.classList.contains("theatre")).toBe(true);
    expect(container.querySelector(".call-header")).toBeNull();
    expect(tab()).toBe("voice");
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(useVoiceStore.getState().theatreMode).toBe(false);
    expect(container.querySelector(".call-header")).not.toBeNull();
  });

  it("goes to the tab the room's card asks for, over the jump to a new stream", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [{ participantId: "bob", identity: "bob", username: "Bob" }] });
    requestCallTab("voice");
    await act(async () => root.render(<VoiceChannelView />));
    expect(container.querySelector(".voice-channel-view")?.getAttribute("data-tab")).toBe("voice");
    expect(useCallTabRequest.getState().tab).toBeNull();

    await act(async () => button("Streams, 1 live").click());
    expect(container.querySelector(".voice-channel-view")?.getAttribute("data-tab")).toBe("streams");
    await act(async () => requestCallTab("voice"));
    expect(container.querySelector(".voice-channel-view")?.getAttribute("data-tab")).toBe("voice");
  });
});
