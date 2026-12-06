import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { container, render, setupRender } from "@/test/render.js";
import { FloatingStream } from "../FloatingStream.js";

setupRender();

const maya = { participantId: "maya", identity: "maya-stream", username: "maya" };
const voiceInitial = useVoiceStore.getState();
const picture = () => container.querySelector(".floating-stream-pip");

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useVoiceStore.setState({ connectedChannelId: "vc", screenSharers: [maya] });
});

describe("FloatingStream", () => {
  it("floats the stream on the main view's stage while you look elsewhere", () => {
    render(<FloatingStream viewingVoice={false} />);
    expect(picture()?.parentElement?.className).toBe("floating-stream-stage");
    expect(picture()?.getAttribute("aria-label")).toBe("maya's screen, picture in picture");
  });

  it("closes when you close it, and comes back when sharing starts afresh", () => {
    render(<FloatingStream viewingVoice={false} />);
    const close = [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Close")!;
    act(() => close.click());
    expect(picture()).toBeNull();

    act(() => useVoiceStore.setState({ screenSharers: [] }));
    act(() => useVoiceStore.setState({ screenSharers: [maya] }));
    expect(picture()).not.toBeNull();
  });

  it("leaves the call view to show its own", () => {
    render(<FloatingStream viewingVoice />);
    expect(picture()).toBeNull();
  });
});
