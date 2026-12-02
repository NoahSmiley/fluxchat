import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { LocalAudioTrack } from "livekit-client";
import { FakeAudioContext, FakeLocalAudioTrack, FakeMediaStream, installMediaFakes } from "./voice-fakes.js";

interface VadOptions {
  getStream: () => Promise<FakeMediaStream>;
  positiveSpeechThreshold: number;
  onSpeechStart: () => void;
  onSpeechEnd: () => void;
  onVADMisfire: () => void;
}

const mocks = vi.hoisted(() => ({
  krispSupported: true,
  vadNew: vi.fn(),
}));

vi.mock("livekit-client", async () => (await import("./voice-fakes.js")).fakeLiveKitModule());
vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));
vi.mock("@livekit/krisp-noise-filter", () => ({
  isKrispNoiseFilterSupported: () => mocks.krispSupported,
  KrispNoiseFilter: () => ({ setEnabled: vi.fn(async () => true), isEnabled: () => true }),
}));
vi.mock("@ricky0123/vad-web", () => ({ MicVAD: { new: mocks.vadNew } }));

import { MicChain, type MicSettings } from "@/stores/voice/mic.js";
import { useKeybindsStore } from "@/stores/keybinds.js";

const settings: MicSettings = {
  audioInputDeviceId: "",
  noiseSuppression: false,
  echoCancellation: true,
  autoGainControl: true,
  voiceGating: true,
  sensitivity: 0.5,
  micVolume: 1,
};

let track: FakeLocalAudioTrack;
let chain: MicChain;
let vads: { options: VadOptions; destroy: ReturnType<typeof vi.fn>; setOptions: ReturnType<typeof vi.fn> }[];

function createChain(overrides: Partial<MicSettings> = {}) {
  chain = new MicChain(track as unknown as LocalAudioTrack, { ...settings, ...overrides });
  return chain;
}

const lastVad = () => vads[vads.length - 1];
const lastCapture = () => track.captures[track.captures.length - 1];
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.clearAllMocks();
  installMediaFakes();
  mocks.krispSupported = true;
  vads = [];
  mocks.vadNew.mockImplementation(async (options: VadOptions) => {
    const vad = { options, destroy: vi.fn(async () => {}), setOptions: vi.fn() };
    vads.push(vad);
    return vad;
  });
  useKeybindsStore.getState().clearKeybind("push-to-talk");
  track = new FakeLocalAudioTrack();
});

afterEach(() => {
  chain.dispose();
  vi.unstubAllGlobals();
});

describe("voice gating", () => {
  it("shuts the gate on the sent track while the VAD keeps listening to a clone", async () => {
    await createChain().start();
    const [vadTrack] = (await lastVad().options.getStream()).getAudioTracks();

    expect(vadTrack).not.toBe(track.mediaStreamTrack);
    expect(vadTrack.enabled).toBe(true);
    expect(track.mediaStreamTrack.enabled).toBe(false);

    lastVad().options.onSpeechStart();
    expect(track.mediaStreamTrack.enabled).toBe(true);
    lastVad().options.onSpeechEnd();
    expect(track.mediaStreamTrack.enabled).toBe(false);
    lastVad().options.onSpeechStart();
    lastVad().options.onVADMisfire();
    expect(track.mediaStreamTrack.enabled).toBe(false);
  });

  it("re-shuts the gate after unmuting instead of transmitting until the next pause", async () => {
    await createChain().start();
    track.setMuted(true);
    track.setMuted(false);

    expect(track.mediaStreamTrack.enabled).toBe(false);
  });

  it("never re-enables a muted track", async () => {
    await createChain().start();
    track.setMuted(true);
    lastVad().options.onSpeechStart();

    expect(track.raw.enabled).toBe(false);
  });

  it("hears the mic again after unmuting when the VAD was rebuilt while muted", async () => {
    await createChain().start();
    track.setMuted(true);
    await chain.setGating(false, 0.5);
    await chain.setGating(true, 0.5);
    const [vadTrack] = (await lastVad().options.getStream()).getAudioTracks();

    expect(vadTrack.enabled).toBe(true);
  });

  it("stands down under push-to-talk", async () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");
    await createChain().start();

    expect(track.mediaStreamTrack.enabled).toBe(true);
  });

  it("hands the raw track back when Krisp takes over", async () => {
    await createChain().start();
    const raw = track.raw;
    expect(raw.enabled).toBe(false);

    await chain.setNoiseSuppression(true);
    await settle();

    expect(track.raw.enabled).toBe(true);
    expect(track.processed!.enabled).toBe(false);
    expect(lastVad().options).not.toBe(vads[0].options);
  });

  it("retunes the running VAD for a sensitivity change", async () => {
    await createChain().start();
    await chain.setGating(true, 0.8);

    expect(mocks.vadNew).toHaveBeenCalledTimes(1);
    expect(lastVad().setOptions).toHaveBeenCalledWith(expect.objectContaining({ positiveSpeechThreshold: 0.78 }));
  });

  it("opens the gate and stops the VAD when gating is turned off", async () => {
    await createChain().start();
    const vad = lastVad();
    const [clone] = (await vad.options.getStream()).getAudioTracks();
    await chain.setGating(false, 0.5);
    await settle();

    expect(track.mediaStreamTrack.enabled).toBe(true);
    expect(vad.destroy).toHaveBeenCalled();
    expect(clone.stop).toHaveBeenCalled();
  });
});

describe("noise suppression", () => {
  it("attaches Krisp on a capture that already has the browser's suppression off", async () => {
    await createChain({ noiseSuppression: true, voiceGating: false }).start();

    expect(track.setProcessor).toHaveBeenCalled();
    expect(track.restartTrack).not.toHaveBeenCalled();
  });

  it("falls back to the browser's suppression when Krisp is unsupported", async () => {
    mocks.krispSupported = false;
    await createChain({ noiseSuppression: true, voiceGating: false }).start();

    expect(track.captures).toEqual([expect.objectContaining({ noiseSuppression: true })]);
  });

  it("swaps between Krisp and the browser's suppression, never running both", async () => {
    await createChain({ voiceGating: false }).start();

    expect(await chain.setNoiseSuppression(true)).toBe(true);
    expect(lastCapture()).toMatchObject({ noiseSuppression: false });
    expect(track.getProcessor()).toBeDefined();

    expect(await chain.setNoiseSuppression(false)).toBe(true);
    expect(lastCapture()).toMatchObject({ noiseSuppression: true });
    expect(track.getProcessor()).toBeUndefined();
  });

  it("reports failure when Krisp cannot be enabled", async () => {
    await createChain({ voiceGating: false }).start();
    mocks.krispSupported = false;

    expect(await chain.setNoiseSuppression(true)).toBe(false);
    expect(lastCapture()).toMatchObject({ noiseSuppression: true });
  });
});

describe("capture changes", () => {
  it("restart capture with the full constraint set and re-attach Krisp", async () => {
    await createChain({ noiseSuppression: true, voiceGating: false }).start();
    await chain.setCapture({ audioInputDeviceId: "usb-mic", echoCancellation: false, autoGainControl: true });

    expect(lastCapture()).toEqual({
      deviceId: "usb-mic",
      echoCancellation: false,
      autoGainControl: true,
      noiseSuppression: false,
      sampleRate: 48000,
      channelCount: 1,
    });
    expect(track.setProcessor).toHaveBeenCalledTimes(2);
  });
});

describe("mic volume", () => {
  it("sends through a gain stage that follows capture restarts", async () => {
    await createChain({ voiceGating: false }).start();
    chain.setVolume(1.5);
    const stageOutput = track.sender.track;
    expect(stageOutput).not.toBe(track.mediaStreamTrack);

    await chain.setCapture(settings);

    expect(track.sender.track).toBe(stageOutput);
    expect(track.sender.replaceTrack).toHaveBeenCalledTimes(2);
  });

  it("leaves the sender alone at unity gain", async () => {
    await createChain({ voiceGating: false }).start();
    expect(track.sender.replaceTrack).not.toHaveBeenCalled();
  });
});

describe("level meter", () => {
  it("reports the capture's RMS level", async () => {
    createChain({ voiceGating: false });
    expect(chain.level()).toBe(0);
    FakeAudioContext.analyserSample = 192;
    expect(chain.level()).toBeCloseTo(0.5);
  });
});

it("dispose releases the VAD, its clone and the audio context", async () => {
  await createChain().start();
  const vad = lastVad();
  const [clone] = (await vad.options.getStream()).getAudioTracks();
  chain.dispose();
  await settle();

  expect(vad.destroy).toHaveBeenCalled();
  expect(clone.stop).toHaveBeenCalled();
  expect(FakeAudioContext.created[0].close).toHaveBeenCalled();
  expect(track.listenerCount()).toBe(0);
});
