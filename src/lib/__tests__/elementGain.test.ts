import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FakeAudioContext, FakeGain, installMediaFakes, routesTo, type FakeNode } from "@/stores/__tests__/voice-fakes.js";
import { resetAudioContext } from "@/lib/audioContext.js";
import { ElementGain, glide, playClip, setCallLevel } from "@/lib/elementGain.js";

/** An element as ElementGain and playClip use one: silent, it plays only as told. */
class FakeElement {
  static all: FakeElement[] = [];
  src = "";
  crossOrigin: string | null = null;
  volume = 1;
  paused = true;
  isConnected = false;
  private listeners: Record<string, (() => void)[]> = {};
  constructor() {
    FakeElement.all.push(this);
  }
  addEventListener(type: string, fn: () => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  emit(type: string) {
    for (const fn of [...(this.listeners[type] ?? [])]) fn();
  }
  play() {
    this.paused = false;
    this.emit("play");
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.emit("pause");
  }
}

const asElement = (el: FakeElement) => el as unknown as HTMLMediaElement;
let ctx: FakeAudioContext;
/** The gain node an element's source feeds. */
const gainOf = (el: FakeElement) => {
  const source = ctx.sources.find((node) => (node as unknown as { mediaElement: unknown }).mediaElement === el)! as FakeNode;
  return [...source.outputs][0] as FakeGain;
};

beforeEach(() => {
  vi.useFakeTimers();
  installMediaFakes();
  FakeElement.all = [];
  vi.stubGlobal("Audio", FakeElement);
  setCallLevel(1);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetAudioContext();
});

describe("an element through the app's AudioContext", () => {
  it("is fetched with CORS and plays through a gain of its own, above 1 when asked", () => {
    const el = new FakeElement();
    new ElementGain(asElement(el), 2.5);
    ctx = FakeAudioContext.created[0];
    expect(el.crossOrigin).toBe("anonymous");
    expect(routesTo(ctx.sources[0], ctx.destination)).toBe(true);
    expect(gainOf(el).gain.value).toBe(2.5);
    expect(el.volume).toBe(1);
  });

  it("glides to a new level while it plays and jumps there while it doesn't", async () => {
    const el = new FakeElement();
    const out = new ElementGain(asElement(el), 1);
    ctx = FakeAudioContext.created[0];
    const gain = gainOf(el).gain;
    out.set(0.5);
    expect(gain.glides).toEqual([]);
    expect(gain.value).toBe(0.5);
    await el.play();
    out.set(0.2);
    out.set(0);
    expect(gain.glides).toEqual([0.2, 0]);
  });

  it("holds the context awake while it plays, and lets it sleep after", async () => {
    const el = new FakeElement();
    const out = new ElementGain(asElement(el), 1);
    ctx = FakeAudioContext.created[0];
    const node = gainOf(el);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(ctx.state).toBe("suspended");
    await el.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.state).toBe("running");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ctx.state).toBe("running");
    el.pause();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(ctx.state).toBe("suspended");
    out.dispose();
    expect(node.disconnect).toHaveBeenCalled();
  });

  it("carries the gain on the element's own volume, up to 1, without Web Audio", () => {
    vi.stubGlobal("AudioContext", undefined);
    resetAudioContext();
    const el = new FakeElement();
    const out = new ElementGain(asElement(el), 0.4);
    expect(el.volume).toBe(0.4);
    out.set(1.8);
    expect(el.volume).toBe(1);
    expect(el.crossOrigin).toBeNull();
  });

  it("glides from where the value is now, holding it first where the param can", () => {
    const at: string[] = [];
    const param = {
      value: 0.7,
      cancelAndHoldAtTime: (t: number) => at.push(`hold ${t}`),
      setTargetAtTime: (v: number, t: number, s: number) => at.push(`target ${v} ${t} ${s}`),
    };
    glide(param as unknown as AudioParam, 0.3, { currentTime: 12 } as BaseAudioContext);
    expect(at).toEqual(["hold 12", "target 0.3 12 0.025"]);
  });
});

describe("clips the call plays (soundboard, intro and exit sounds)", () => {
  it("play at their volume times the call's level, and follow it while they play", async () => {
    setCallLevel(1.5);
    const done = vi.fn();
    playClip("http://flux.test/files/a/boom.mp3", 0.6, done);
    const [el] = FakeElement.all;
    ctx = FakeAudioContext.created[0];
    expect(el.src).toBe("http://flux.test/files/a/boom.mp3");
    expect(el.paused).toBe(false);
    const { gain } = gainOf(el);
    expect(gain.value).toBeCloseTo(0.9);
    // The output volume turned down, then a deafen: the clip playing follows, gliding.
    setCallLevel(0.5);
    setCallLevel(0);
    expect(gain.glides.map((v) => +v.toFixed(3))).toEqual([0.3, 0]);
    el.emit("ended");
    expect(done).toHaveBeenCalledTimes(1);
    // Done, it is let go: no more changes reach it.
    setCallLevel(1);
    expect(gain.glides).toHaveLength(2);
  });

  it("start silent while the call is deafened", () => {
    setCallLevel(0);
    playClip("http://flux.test/files/a/boom.mp3", 1);
    ctx = FakeAudioContext.created[0];
    expect(gainOf(FakeElement.all[0]).gain.value).toBe(0);
  });
});
