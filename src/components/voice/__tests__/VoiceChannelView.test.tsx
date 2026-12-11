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
import { FloatingStream } from "../FloatingStream.js";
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

const BOB = { participantId: "bob", identity: "bob-stream", username: "Bob", sharing: "Zed" };
const DAN = { participantId: "dan", identity: "dan-stream", username: "Dan" };
/** The call view as MainLayout has it: the floating player beside it. */
const app = () => (
  <>
    <VoiceChannelView />
    <FloatingStream />
  </>
);
const watchedTile = () => container.querySelector(".streams-area .stream-tile");
const floating = () => container.querySelector(".floating-stream-pip");
const cards = () => [...container.querySelectorAll(".stream-card")].map((c) => c.querySelector(".stream-card-name")?.textContent);

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useCallTabRequest.setState({ tab: null, shown: null });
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
    expect([...container.querySelectorAll("button.call-face-button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Volume for Bob"]);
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

  it("changes neither the tab nor the stage when a stream starts or stops, and plays nothing", async () => {
    connect();
    await act(async () => root.render(app()));
    const sizes = () => [...container.querySelectorAll<HTMLElement>(".call-stage .ui-avatar")].map((a) => a.style.getPropertyValue("--avatar-size"));
    const before = sizes();

    await act(async () => useVoiceStore.setState({ screenSharers: [BOB] }));
    expect(tab()).toBe("voice");
    expect(sizes()).toEqual(before);
    expect([...container.querySelectorAll(".call-stage .call-face-name")].map((el) => el.textContent)).toEqual(["Me", "Bob", "Carol"]);
    expect(container.querySelector("video, .stream-tile, .call-stage-strip, .floating-stream-pip")).toBeNull();
    // Announced: his screen mark, and Watch under his name.
    expect(button("Watch Bob's screen").textContent).toBe("Watch");
    expect(useVoiceStore.getState().watchedScreenShare).toBeNull();

    // From Music, too: it stays.
    await act(async () => button("Music").click());
    await act(async () => useVoiceStore.setState({ screenSharers: [] }));
    await act(async () => useVoiceStore.setState({ screenSharers: [BOB] }));
    expect(tab()).toBe("music");
    expect(floating()).toBeNull();
  });

  it("opens Streams with the stream playing when you choose Watch on the stage", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [BOB] });
    await act(async () => root.render(app()));
    await act(async () => button("Watch Bob's screen").click());
    expect(useVoiceStore.getState().watchedScreenShare).toBe("bob");
    expect(tab()).toBe("streams");
    expect(watchedTile()?.querySelector(".stream-tile-label")?.textContent).toBe("Bob");
    expect(watchedTile()?.querySelector("video")).not.toBeNull();
    // The Streams tab shows it itself: no floating copy.
    expect(floating()).toBeNull();
  });

  it("lists live streams you don't watch as cards with Watch, and no video", async () => {
    connect();
    useVoiceStore.setState({
      participants: [...useVoiceStore.getState().participants, { userId: "dan", username: "Dan", isMuted: false, isDeafened: false }],
      screenSharers: [BOB, DAN],
      streamViewers: { bob: ["carol"], dan: [] },
    });
    await act(async () => root.render(app()));
    await act(async () => button("Streams, 2 live").click());
    expect(cards()).toEqual(["Bob", "Dan"]);
    expect([...container.querySelectorAll(".stream-card-meta")].map((el) => el.textContent)).toEqual(["Zed·1 watching", "No one watching"]);
    expect(container.querySelector(".streams-tab-view video")).toBeNull();

    await act(async () => button("Watch Dan's screen").click());
    expect(useVoiceStore.getState().watchedScreenShare).toBe("dan");
    expect(watchedTile()?.querySelector(".stream-tile-label")?.textContent).toBe("Dan");
    // The rest stay cards under it.
    expect(cards()).toEqual(["Bob"]);

    // Watching another ends the first.
    await act(async () => button("Watch Bob's screen").click());
    expect(useVoiceStore.getState().watchedScreenShare).toBe("bob");
    expect(cards()).toEqual(["Dan"]);
  });

  it("stops watching in one click, back to the cards", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [BOB], watchedScreenShare: "bob" });
    requestCallTab("streams");
    await act(async () => root.render(app()));
    expect(tab()).toBe("streams");
    await act(async () => button("Stop watching").click());
    expect(useVoiceStore.getState().watchedScreenShare).toBeNull();
    expect(watchedTile()).toBeNull();
    expect(cards()).toEqual(["Bob"]);
  });

  it("floats the watched stream over Voice, Music and Sounds, and only a watched one", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [BOB] });
    await act(async () => root.render(app()));
    // Live but not chosen: nothing floats anywhere.
    for (const t of ["Music", "Sounds", "Voice"]) {
      await act(async () => button(t).click());
      expect(floating()).toBeNull();
    }

    await act(async () => useVoiceStore.getState().watchScreenShare("bob"));
    for (const t of ["Voice", "Music", "Sounds"]) {
      await act(async () => button(t).click());
      expect(floating()?.getAttribute("aria-label")).toBe("Bob's screen, picture in picture");
    }
    // Switching tabs never ended it.
    expect(useVoiceStore.getState().watchedScreenShare).toBe("bob");
    await act(async () => button("Streams, 1 live").click());
    expect(floating()).toBeNull();
    expect(watchedTile()).not.toBeNull();
  });

  it("offers theatre mode only for the stream you chose, from Streams, and Escape leaves it", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [BOB] });
    await act(async () => root.render(app()));
    await act(async () => button("Streams, 1 live").click());
    // Nothing chosen: no player, no theatre.
    expect(container.querySelector('[aria-label="Theatre mode"]')).toBeNull();
    await act(async () => useVoiceStore.getState().toggleTheatreMode());
    expect(container.querySelector(".voice-channel-view")?.classList.contains("theatre")).toBe(false);

    await act(async () => button("Watch Bob's screen").click());
    await act(async () => button("Theatre mode").click());
    expect(container.querySelector(".voice-channel-view")?.classList.contains("theatre")).toBe(true);
    expect(container.querySelector(".call-header")).toBeNull();
    expect(useVoiceStore.getState().watchedScreenShare).toBe("bob");
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(useVoiceStore.getState().theatreMode).toBe(false);
    expect(container.querySelector(".call-header")).not.toBeNull();
    expect(useVoiceStore.getState().watchedScreenShare).toBe("bob");
  });

  it("leaves theatre mode, but keeps watching, when you go to another tab", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [BOB], watchedScreenShare: "bob" });
    requestCallTab("streams");
    await act(async () => root.render(app()));
    await act(async () => button("Theatre mode").click());
    await act(async () => requestCallTab("voice"));
    expect(useVoiceStore.getState()).toMatchObject({ theatreMode: false, watchedScreenShare: "bob" });
    expect(floating()).not.toBeNull();
  });

  it("goes to the tab the room's card asks for", async () => {
    connect();
    useVoiceStore.setState({ screenSharers: [BOB] });
    requestCallTab("voice");
    await act(async () => root.render(app()));
    expect(tab()).toBe("voice");
    expect(useCallTabRequest.getState().tab).toBeNull();

    await act(async () => button("Streams, 1 live").click());
    expect(tab()).toBe("streams");
    await act(async () => requestCallTab("voice"));
    expect(tab()).toBe("voice");
  });

  it("says which tab shows while it is open, for the floating player and the toasts", async () => {
    connect();
    await act(async () => root.render(app()));
    expect(useCallTabRequest.getState().shown).toBe("voice");
    await act(async () => button("Music").click());
    expect(useCallTabRequest.getState().shown).toBe("music");
    act(() => root.unmount());
    expect(useCallTabRequest.getState().shown).toBeNull();
    root = createRoot(container);
  });
});
