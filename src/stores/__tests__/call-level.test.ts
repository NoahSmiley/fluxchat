import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));
vi.mock("@/lib/elementGain.js", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/elementGain.js")>()),
  setCallLevel: vi.fn(),
}));

import { setCallLevel } from "@/lib/elementGain.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { DEFAULT_SETTINGS } from "@/stores/voice/types.js";
import { callOutputLevel } from "@/stores/voice/output-level.js";

const level = (patch: { speakerVolume?: number; isDeafened?: boolean; serverDeafened?: boolean }) =>
  callOutputLevel({
    audioSettings: { ...DEFAULT_SETTINGS, speakerVolume: patch.speakerVolume ?? 1 },
    isDeafened: !!patch.isDeafened,
    serverDeafened: !!patch.serverDeafened,
  });

beforeEach(() => {
  useVoiceStore.setState({ isDeafened: false, serverDeafened: false, audioSettings: { ...DEFAULT_SETTINGS } });
  vi.mocked(setCallLevel).mockClear();
});

describe("the call's output level", () => {
  it("is the output volume, past 100% too, and nothing while deafened by yourself or a moderator", () => {
    expect(level({ speakerVolume: 0.5 })).toBe(0.5);
    expect(level({ speakerVolume: 1.6 })).toBe(1.6);
    expect(level({ speakerVolume: 0.8, isDeafened: true })).toBe(0);
    expect(level({ speakerVolume: 0.8, serverDeafened: true })).toBe(0);
  });

  it("reaches the clips the call plays at once on every change", () => {
    useVoiceStore.getState().updateAudioSetting("speakerVolume", 0.8);
    expect(setCallLevel).toHaveBeenLastCalledWith(0.8);
    useVoiceStore.setState({ isDeafened: true });
    expect(setCallLevel).toHaveBeenLastCalledWith(0);
    useVoiceStore.setState({ isDeafened: false });
    expect(setCallLevel).toHaveBeenLastCalledWith(0.8);
    useVoiceStore.setState({ serverDeafened: true });
    expect(setCallLevel).toHaveBeenLastCalledWith(0);
    // Changes that leave the level where it is aren't passed on.
    const calls = vi.mocked(setCallLevel).mock.calls.length;
    useVoiceStore.setState({ isDeafened: true });
    expect(vi.mocked(setCallLevel).mock.calls.length).toBe(calls);
  });
});
