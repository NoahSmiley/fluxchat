import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { Channel } from "@/types/shared.js";

/** A stream starting while you look elsewhere: announced in a toast with Watch, never played. */

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useCallTabRequest } from "@/stores/voice/call-tab.js";
import { render, setupRender } from "@/test/render.js";
import { STREAM_TOAST_MS, StreamToasts } from "../StreamToasts.js";

setupRender();

const maya = { participantId: "maya", identity: "maya-stream", username: "maya", sharing: "Zed" };
const voiceInitial = useVoiceStore.getState();
const toasts = () => [...document.querySelectorAll(".toast")];
const titles = () => toasts().map((t) => t.querySelector(".toast-title")?.textContent);
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".toast button")].find((b) => b.getAttribute("aria-label") === label || b.textContent === label)!;
const selectChannel = vi.fn(async (_id: string) => {});

function streamStarts(sharer = maya) {
  act(() => useVoiceStore.setState((s) => ({
    screenSharers: [...s.screenSharers, sharer],
    streamStarts: { ...s.streamStarts, [sharer.participantId]: Date.now() },
  })));
}

beforeEach(() => {
  vi.useFakeTimers();
  useVoiceStore.setState(voiceInitial, true);
  useVoiceStore.setState({ connectedChannelId: "vc", localIdentity: "me" });
  useCallTabRequest.setState({ tab: null, shown: null });
  useChatStore.setState({ channels: [{ id: "vc", serverId: "srv", name: "Lounge", type: "voice" } as Channel], activeServerId: "srv", activeChannelId: "general", selectChannel });
  useDMStore.setState({ showingDMs: false });
  selectChannel.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("stream toasts", () => {
  it("renders nothing, and settles, outside a call", () => {
    useVoiceStore.setState({ connectedChannelId: null, screenSharers: [maya], streamStarts: { maya: Date.now() } });
    render(<StreamToasts />);
    act(() => useVoiceStore.setState({ isMuted: true }));
    expect(toasts()).toHaveLength(0);
  });


  it("announces a stream that starts while you're in a chat, with what it shares and Watch", () => {
    render(<StreamToasts />);
    streamStarts();
    expect(titles()).toEqual(["maya is streaming"]);
    expect(toasts()[0].querySelector(".toast-description")?.textContent).toBe("Zed");
    expect(useVoiceStore.getState().watchedScreenShare).toBeNull();
  });

  it("opens the call's Streams tab with the stream playing on Watch", async () => {
    useDMStore.setState({ showingDMs: true });
    render(<StreamToasts />);
    streamStarts();
    await act(async () => button("Watch maya's screen").click());
    expect(useVoiceStore.getState().watchedScreenShare).toBe("maya");
    expect(useCallTabRequest.getState().tab).toBe("streams");
    expect(useDMStore.getState().showingDMs).toBe(false);
    expect(selectChannel).toHaveBeenCalledWith("vc");
  });

  it("goes on Dismiss, after a while, or once the stream ends", () => {
    render(<StreamToasts />);
    streamStarts();
    act(() => button("Dismiss").click());
    act(() => vi.advanceTimersByTime(1000));
    expect(toasts()).toHaveLength(0);

    streamStarts({ ...maya, participantId: "tim", identity: "tim-stream", username: "tim" });
    expect(titles()).toEqual(["tim is streaming"]);
    act(() => vi.advanceTimersByTime(STREAM_TOAST_MS + 1000));
    act(() => vi.advanceTimersByTime(1000));
    expect(toasts()).toHaveLength(0);

    streamStarts({ ...maya, participantId: "eve", identity: "eve-stream", username: "eve" });
    act(() => useVoiceStore.setState({ screenSharers: [] }));
    act(() => vi.advanceTimersByTime(1000));
    expect(toasts()).toHaveLength(0);
  });

  it("isn't shown while the call's Voice or Streams tab says it already", () => {
    useCallTabRequest.setState({ shown: "voice" });
    render(<StreamToasts />);
    streamStarts();
    expect(toasts()).toHaveLength(0);
    // Off to Music: it was said on Voice, so it doesn't come back.
    act(() => useCallTabRequest.setState({ shown: "music" }));
    expect(toasts()).toHaveLength(0);
  });

  it("is never shown for your own stream, or for streams live when you joined", () => {
    render(<StreamToasts />);
    act(() => useVoiceStore.setState({
      screenSharers: [{ participantId: "me", identity: "me-stream", username: "me" }, { participantId: "bob", identity: "bob", username: "bob" }],
      streamStarts: { me: Date.now() },
    }));
    expect(toasts()).toHaveLength(0);
  });
});
