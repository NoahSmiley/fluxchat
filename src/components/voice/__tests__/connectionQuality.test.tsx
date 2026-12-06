import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { Room } from "livekit-client";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import type { Channel } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore, type NativeStats } from "@/stores/voice/native.js";
import { container, render, setupRender } from "@/test/render.js";
import { ConnectionReadout } from "../ConnectionReadout.js";
import { VoiceStatusBar } from "../VoiceStatusBar.js";

setupRender();

const room = { id: "vc", serverId: "srv", name: "Lounge", type: "voice", bitrate: null, isRoom: true } as Channel;
const voiceInitial = useVoiceStore.getState();
const nativeInitial = useNativeVoiceStore.getState();

function engine(playoutTargetMs: number): NativeStats {
  return { connection: "connected", playoutTargetMs, playoutBufferMs: playoutTargetMs, playoutUnderruns: 0, playoutConcealedMs: 0 } as NativeStats;
}

/** A screen room whose transport reports this round trip. */
function screenRoom(rttMs: number): Room {
  const report = new Map([["pair", { type: "candidate-pair", nominated: true, currentRoundTripTime: rttMs / 1000 }]]);
  return { engine: { pcManager: { subscriber: { getStats: async () => report } } } } as unknown as Room;
}

/** What the call header and the voice panel each say about the connection. */
function readouts() {
  const header = container.querySelector(".call-quality")!;
  const panel = container.querySelector(".voice-panel-status")!;
  return {
    header: { word: header.textContent, bars: header.querySelector(".call-signal")!.getAttribute("data-grade") },
    panel: { word: panel.querySelector(".voice-panel-state")!.textContent, bars: panel.querySelector(".call-signal")!.getAttribute("data-grade") },
  };
}

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useNativeVoiceStore.setState(nativeInitial, true);
  useChatStore.setState({ channels: [room], activeChannelId: null, activeServerId: "srv" });
  useVoiceStore.setState({ connectedChannelId: "vc" });
});

describe("the connection readout", () => {
  it("says the same in the call header and the voice panel when the voice engine struggles", async () => {
    useNativeVoiceStore.setState({ stats: engine(72) });
    render(<><ConnectionReadout /><VoiceStatusBar /></>);
    await act(async () => {});

    const { header, panel } = readouts();
    expect(header).toEqual({ word: "Poor", bars: "poor" });
    expect(panel).toEqual(header);
  });

  it("grades by the worse of the round trip and the voice engine", async () => {
    useNativeVoiceStore.setState({ stats: engine(20) });
    useVoiceStore.setState({ screenRoom: screenRoom(342) });
    render(<><ConnectionReadout /><VoiceStatusBar /></>);
    await act(async () => {});

    const { header, panel } = readouts();
    expect(header).toEqual({ word: "Poor", bars: "poor" });
    expect(panel).toEqual(header);
  });

  it("is good only when both measurements are", async () => {
    useNativeVoiceStore.setState({ stats: engine(20) });
    useVoiceStore.setState({ screenRoom: screenRoom(24) });
    render(<><ConnectionReadout /><VoiceStatusBar /></>);
    await act(async () => {});

    const { header, panel } = readouts();
    expect(header).toEqual({ word: "Good", bars: "good" });
    expect(panel).toEqual(header);
  });
});
