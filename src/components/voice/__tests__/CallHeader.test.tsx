import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore, type NativeStats } from "@/stores/voice/native.js";
import { container, render, setupRender } from "@/test/render.js";
import { CallHeader } from "../CallHeader.js";

setupRender();

const voiceInitial = useVoiceStore.getState();
const nativeInitial = useNativeVoiceStore.getState();

/** The header as wide as the main view beside the default sidebar in a window this wide. */
function headerWidth(windowWidth: number) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("call-header") ? windowWidth - 304 : 0;
  });
}

function encryption(state: "encrypted" | "failed") {
  useVoiceStore.setState({ e2ee: { state, epoch: state === "encrypted" ? 4 : null, callCode: null, roster: [] } });
}

const readouts = () => [...container.querySelectorAll(".call-header-end button")].map((b) => b.textContent);
const header = () => <CallHeader channelName="Room 1" people={5} streams={0} tab="voice" onTab={() => {}} />;

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useNativeVoiceStore.setState(nativeInitial, true);
  useVoiceStore.setState({ connectedChannelId: "vc", localIdentity: "me" });
  useNativeVoiceStore.setState({ stats: { connection: "connected", playoutTargetMs: 20, playoutUnderruns: 0 } as NativeStats });
});
afterEach(() => vi.restoreAllMocks());

describe("CallHeader", () => {
  it("says the encryption and the connection in words when there is room", () => {
    headerWidth(1280);
    encryption("encrypted");
    render(header());
    expect(readouts()).toEqual(["Encrypted", "Good"]);
  });

  it("keeps only their icons in a small window, so they never run under the tabs", () => {
    headerWidth(940);
    encryption("encrypted");
    render(header());
    expect(readouts()).toEqual(["", ""]);
    // Still named for screen readers.
    const labels = [...container.querySelectorAll(".call-header-end button")].map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual(["End-to-end encrypted. Show call code and who can hear", "Connection: Good. Show details"]);
  });

  it("keeps the words of a problem however narrow", () => {
    headerWidth(940);
    encryption("failed");
    render(header());
    expect(readouts()).toEqual(["Not encrypted", ""]);
  });
});
