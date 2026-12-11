// A call at rest costs nothing to show: once the faces have settled, nothing on the call's view
// runs a frame loop or polls faster than the connection readout's 2 s, whoever speaks. In a call
// most of the CPU should be the voice engine's; the measurements behind this found the view idle
// (no React commit for seconds at a time, no animation running), and this keeps it so.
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
import { VoiceChannelView } from "../VoiceChannelView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const channel = { id: "vc", serverId: "srv", name: "Lounge", type: "voice", bitrate: null, isRoom: false } as Channel;
const voiceInitial = useVoiceStore.getState();
/** The slowest a view may poll: the connection readout's round trip, every 2 s. */
const SLOWEST_POLL_MS = 2000;

let container: HTMLDivElement;
let root: Root;
const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useChatStore.setState({ channels: [channel], activeChannelId: "vc", activeServerId: "srv", members: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("a call at rest", () => {
  it("runs no frame loop and polls no faster than every 2 s, whoever speaks", async () => {
    const intervals: number[] = [];
    const setIntervalReal = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      // jsdom's own frame clock (its requestAnimationFrame) runs on an interval too: not the app's.
      if (!/node_modules[\\/]jsdom/.test(new Error().stack ?? "")) intervals.push(Number(ms ?? 0));
      return setIntervalReal(handler, ms, ...args);
    }) as typeof setInterval);
    const frames = vi.spyOn(globalThis, "requestAnimationFrame");

    useVoiceStore.setState({
      connectedChannelId: "vc",
      localIdentity: "me",
      participants: [
        { userId: "me", username: "Me", isMuted: false, isDeafened: false },
        { userId: "bob", username: "Bob", isMuted: false, isDeafened: false },
        { userId: "cat", username: "Cat", isMuted: true, isDeafened: false },
      ],
      channelParticipants: { vc: [{ userId: "me", username: "Me" }, { userId: "bob", username: "Bob" }, { userId: "cat", username: "Cat" }] },
    });
    await act(async () => root.render(<VoiceChannelView />));
    expect(container.querySelector(".voice-channel-view")).not.toBeNull();

    // People start and stop speaking, as the engine reports it (only on a change).
    for (const speaking of [["bob"], ["bob", "me"], ["me"], []]) {
      act(() => useVoiceStore.setState({ speakingUserIds: new Set(speaking) }));
      await wait(50);
    }
    // Whatever moved has settled within 400 ms; after that, not one more frame is asked for.
    await wait(400);
    const settled = frames.mock.calls.length;
    await wait(500);
    expect(frames.mock.calls.length).toBe(settled);
    expect(intervals.filter((ms) => ms < SLOWEST_POLL_MS)).toEqual([]);
  });
});
