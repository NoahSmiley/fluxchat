import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { Channel } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", () => ({ getSoundboardSounds: vi.fn(async () => []) }));
vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { selfMuted, useVoiceStore } from "@/stores/voice/index.js";
import type { VoiceState } from "@/stores/voice/types.js";
import { AnimatedUserRows } from "@/components/sidebar/JoinVoiceHelpers.js";
import { container, render, setupRender } from "@/test/render.js";
import { VoiceChannelView } from "../VoiceChannelView.js";
import { VoiceStatusBar } from "../VoiceStatusBar.js";

setupRender();

const room = { id: "vc", serverId: "srv", name: "Lounge", type: "voice", bitrate: null, isRoom: false } as Channel;
const voiceInitial = useVoiceStore.getState();
const dmInitial = useDMStore.getState();

/** Your room in the sidebar, its rows from the call as JoinVoiceSection hands them over. */
function SidebarRoom() {
  const participants = useVoiceStore((s) => s.participants);
  return (
    <AnimatedUserRows
      participants={participants.map((p) => ({ userId: p.userId, username: p.username }))}
      members={[]}
      roomId="vc"
      voiceParticipants={participants}
      screenSharerIds={new Set()}
    />
  );
}

/**
 * The call as the engine leaves it: `transmitting` its word on the gate, `heldKeys` the holds
 * reported, and our own tile as the store builds it from them (`applyNativeParticipants`, whose
 * own tests drive it from the engine's events).
 */
function call(state: Partial<VoiceState>) {
  act(() => {
    useVoiceStore.setState(state);
    const s = useVoiceStore.getState();
    useVoiceStore.setState({
      participants: [
        { userId: "me", username: "Me", isMuted: selfMuted(s), isDeafened: s.isDeafened, moderated: false },
        { userId: "bob", username: "Bob", isMuted: false, isDeafened: false, moderated: false },
      ],
    });
  });
}

/** Every place your mute shows. */
function marks() {
  const mic = [...container.querySelectorAll<HTMLElement>("[data-mic]")];
  const face = container.querySelector<HTMLElement>(".call-face[data-self] .call-face-state");
  const row = [...container.querySelectorAll<HTMLElement>(".voice-user")]
    .find((r) => r.querySelector(".voice-user-name")?.textContent === "Me");
  return {
    // The call's controls bar and the sidebar's voice panel.
    micButtons: mic.map((b) => ({ look: b.dataset.mic, pressed: b.getAttribute("aria-pressed"), tone: b.dataset.pressedTone })),
    face: face?.getAttribute("aria-label") ?? null,
    row: row?.querySelector(".voice-user-name")?.getAttribute("aria-label"),
    rowMark: !!row?.querySelector('[aria-label="Muted"], [title="Muted"]'),
  };
}

const MUTED = {
  micButtons: [{ look: "held", pressed: "true", tone: "danger" }, { look: "held", pressed: "true", tone: "danger" }],
  face: "Muted",
  row: "Me, muted",
  rowMark: true,
};
const LIVE = {
  micButtons: [{ look: "live", pressed: "false", tone: "danger" }, { look: "live", pressed: "false", tone: "danger" }],
  face: null,
  row: "Me",
  rowMark: false,
};

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useVoiceStore.setState(voiceInitial, true);
  useChatStore.setState({ channels: [room], activeChannelId: "vc", activeServerId: "srv", members: [] });
  // The DM list in front (after the server, which ends it), so the sidebar's voice panel shows
  // beside the open call view.
  useDMStore.setState({ ...dmInitial, showingDMs: true });
  useVoiceStore.setState({
    connectedChannelId: "vc",
    localIdentity: "me",
    channelParticipants: { vc: [{ userId: "me", username: "Me" }, { userId: "bob", username: "Bob" }] },
  });
});

describe("your own mute marks", () => {
  // Others see you muted while you hold push to mute (the engine mutes your track): so do you, on
  // the mic buttons, your face, your room row; your mute setting stays off.
  it("show everywhere while push to mute is held, and clear the moment it's let go", async () => {
    call({ transmitting: true });
    render(<><VoiceChannelView /><SidebarRoom /><VoiceStatusBar /></>);
    await act(async () => {});
    expect(marks()).toEqual(LIVE);

    call({ transmitting: false, heldKeys: { talk: 0, mute: 1 } });
    expect(marks()).toEqual(MUTED);
    expect(useVoiceStore.getState().isMuted).toBe(false);

    call({ transmitting: true, heldKeys: { talk: 0, mute: 0 } });
    expect(marks()).toEqual(LIVE);

    // Held with Flux in the background: the hook's report, the same marks.
    call({ transmitting: false, heldKeys: { talk: 0, mute: 2 } });
    expect(marks()).toEqual(MUTED);
    call({ transmitting: true, heldKeys: { talk: 0, mute: 0 } });
    expect(marks()).toEqual(LIVE);
  });

  // Push to talk not held: the others see you muted, so your face and row say so; the mic button
  // shows the microphone off without the red of a mute a click would undo.
  it("show push to talk waiting for its key as the others see it", async () => {
    act(() => useVoiceStore.setState({ audioSettings: { ...voiceInitial.audioSettings, pushToTalk: true } }));
    call({ transmitting: false });
    render(<><VoiceChannelView /><SidebarRoom /><VoiceStatusBar /></>);
    await act(async () => {});
    expect(marks()).toMatchObject({ face: "Muted", row: "Me, muted", rowMark: true });
    expect(marks().micButtons).toEqual([
      { look: "waiting", pressed: "false", tone: "danger" },
      { look: "waiting", pressed: "false", tone: "danger" },
    ]);

    call({ transmitting: true, heldKeys: { talk: 1, mute: 0 } });
    expect(marks()).toEqual(LIVE);
  });

  it("show your own mute as before", async () => {
    call({ transmitting: false, isMuted: true });
    render(<><VoiceChannelView /><SidebarRoom /><VoiceStatusBar /></>);
    await act(async () => {});
    expect(marks()).toMatchObject({ face: "Muted", row: "Me, muted", rowMark: true });
    expect(marks().micButtons.map((b) => b.look)).toEqual(["muted", "muted"]);
  });
});
