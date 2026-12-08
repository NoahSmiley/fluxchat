import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAudioContext, installMediaFakes } from "@/stores/__tests__/voice-fakes.js";
import { audioContext, audioContextFor, holdAudio, prepareAudioContext } from "@/lib/audioContext.js";
import { playMessageSound } from "@/lib/notifications.js";
import { playMuteSound, playPresenceSound } from "@/lib/sounds.js";

/** What a sound needs of a context beyond the fakes' nodes. */
class SoundContext extends FakeAudioContext {
  createOscillator() {
    return Object.assign(this.createGain(), { type: "", frequency: { value: 0, setValueAtTime() {} }, start() {}, stop() {} });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  installMediaFakes();
  vi.stubGlobal("AudioContext", SoundContext);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the app's one AudioContext", () => {
  it("is made once the app is idle after starting, and sleeps until something plays", async () => {
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => setTimeout(cb, 50));
    prepareAudioContext();
    expect(FakeAudioContext.created).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(FakeAudioContext.created).toHaveLength(1);
    expect(audioContext()!.state).toBe("suspended");
  });

  it("is the same one for interface sounds, chimes and everything else", async () => {
    const ctx = audioContext();
    playMuteSound();
    playPresenceSound("join");
    playMessageSound();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeAudioContext.created).toHaveLength(1);
    expect(audioContext()).toBe(ctx);
    expect(FakeAudioContext.created[0].close).not.toHaveBeenCalled();
  });

  it("wakes for a sound and goes back to sleep after it", async () => {
    const ctx = audioContext() as unknown as FakeAudioContext;
    await ctx.suspend();
    playMuteSound();
    expect(ctx.resume).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(ctx.state).toBe("running");
    await vi.advanceTimersByTimeAsync(5000);
    expect(ctx.state).toBe("suspended");
  });

  it("stays awake while anything holds it, however long", async () => {
    const ctx = audioContext() as unknown as FakeAudioContext;
    const release = holdAudio();
    audioContextFor(200);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ctx.state).toBe("running");
    release();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ctx.state).toBe("suspended");
  });

  it("goes back to sleep when something else wakes it with nothing to play", async () => {
    const ctx = audioContext() as unknown as FakeAudioContext;
    await ctx.suspend();
    // livekit-client resumes the context it is given as its room connects.
    await ctx.resume();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ctx.state).toBe("suspended");
  });
});
