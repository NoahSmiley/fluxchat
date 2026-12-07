import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MusicEntry, RoomMusic } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", () => ({
  getStreamGrant: vi.fn(async (_channel: string, entryId: string, quality: "original" | "opus", startMs: number) => ({
    url: `http://flux.test/api/music/stream/${entryId}-${quality}-${startMs}`,
    quality, startMs, bitrate: quality === "opus" ? 160_000 : 1_000_000,
  })),
}));
// The room's clock is this computer's (faked) clock in these tests.
vi.mock("@/stores/music/clock.js", () => ({ serverNow: () => Date.now() }));

import * as api from "@/lib/api/index.js";
import { RoomPlayer, type PlaybackStatus } from "@/stores/music/player.js";

/** An audio element as far as the player uses one: it plays exactly as told, on the (fake) clock. */
class FakeAudio {
  static all: FakeAudio[] = [];
  src = "";
  paused = true;
  volume = 1;
  private at = 0;
  private since = 0;
  private rate = 1;
  get currentTime() {
    return this.at + (this.paused ? 0 : ((Date.now() - this.since) / 1000) * this.rate);
  }
  set currentTime(value: number) {
    this.at = value;
    this.since = Date.now();
  }
  /** Folds the time played so far into `at`, before the rate or the paused state changes. */
  private fold() {
    this.currentTime = this.at + (this.paused ? 0 : ((Date.now() - this.since) / 1000) * this.rate);
  }
  get playbackRate() {
    return this.rate;
  }
  set playbackRate(value: number) {
    this.fold();
    this.rate = value;
  }
  readyState = 4;
  preload = "";
  error = null;
  buffered = { length: 1, start: () => 0, end: () => 10_000 };
  played: number[] = [];
  private listeners: Record<string, (() => void)[]> = {};
  constructor() {
    FakeAudio.all.push(this);
  }
  addEventListener(type: string, fn: () => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  emit(type: string) {
    for (const fn of this.listeners[type] ?? []) fn();
  }
  play() {
    this.fold();
    this.paused = false;
    this.played.push(Date.now());
    this.emit("playing");
    return Promise.resolve();
  }
  pause() {
    this.fold();
    this.paused = true;
  }
  load() {}
  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }
}

const entry = (id: string, durationMs = 200_000): MusicEntry => ({
  id, source: "library", sourceId: `t-${id}`, title: id, artist: "A", durationMs, addedBy: "u", addedByName: "u",
  quality: { codec: "flac", lossless: true },
});

function room(startedAt: number | null, queue: MusicEntry[] = [], current = entry("a")): RoomMusic {
  return { current: { entry: current, startedAt, pausedAt: startedAt === null ? 5_000 : null, loading: false }, queue, serverTime: Date.now(), requests: false, library: true };
}

const lastGrant = () => {
  const calls = vi.mocked(api.getStreamGrant).mock.calls;
  return calls[calls.length - 1];
};

let player: RoomPlayer;
let statuses: PlaybackStatus[];
const settle = async (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  vi.stubGlobal("Audio", FakeAudio);
  FakeAudio.all = [];
  vi.mocked(api.getStreamGrant).mockClear();
  statuses = [];
  player = new RoomPlayer("vc", (s) => statuses.push(s));
});

afterEach(() => {
  player.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RoomPlayer", () => {
  it("starts a scheduled track at its instant, a little early for this computer's start delay", async () => {
    player.setState(room(Date.now() + 1000));
    await settle();
    const [audio] = FakeAudio.all;
    expect(audio.src).toContain("/api/music/stream/a-original-0");
    expect(audio.paused).toBe(true);
    await settle(1000);
    expect(audio.paused).toBe(false);
    // Called 60 ms ahead of the instant: what this computer is first assumed to take.
    expect(audio.played[0]).toBe(1_000_000 + 1000 - 60);
  });

  it("joins mid-song where the room is", async () => {
    player.setState(room(Date.now() - 30_000));
    await settle();
    const [audio] = FakeAudio.all;
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBeCloseTo(30.04, 2);
  });

  it("nudges a player that drifts and jumps one that is far off", async () => {
    const started = Date.now() - 10_000;
    player.setState(room(started));
    await settle();
    const [audio] = FakeAudio.all;
    // 100 ms ahead of the room: slowed by 3% (a tenth of a second is past the 3% cap), then
    // back to normal once it is in step.
    audio.currentTime = (Date.now() - started + 100) / 1000;
    await settle(800);
    expect(audio.playbackRate).toBe(0.97);
    await settle(4000);
    expect(audio.playbackRate).toBe(1);
    expect(Math.abs(audio.currentTime * 1000 - (Date.now() - started))).toBeLessThan(10);
    // Half a second behind: a jump to the room's place.
    audio.currentTime = (Date.now() - started - 500) / 1000;
    await settle(800);
    expect(Math.abs(audio.currentTime * 1000 - (Date.now() - started))).toBeLessThan(100);
  });

  it("hands over to the preloaded next track at the instant the last ends, without waiting for the server", async () => {
    player.setState(room(Date.now() - 9_500, [entry("b")], entry("a", 10_000)));
    await settle();
    const [current, next] = FakeAudio.all;
    expect(next.src).toContain("/api/music/stream/b-original-0");
    expect(next.paused).toBe(true);
    await settle(400);
    expect(next.paused).toBe(true);
    await settle(400);
    expect(next.paused).toBe(false);
    expect(current.src).toBe("");
  });

  it("drops to Opus from where the room is after two stalls, for this listener only", async () => {
    const started = Date.now() - 60_000;
    player.setState(room(started));
    await settle();
    const [audio] = FakeAudio.all;
    audio.emit("waiting");
    audio.emit("waiting");
    await settle(200);
    const asked = lastGrant();
    expect(asked[2]).toBe("opus");
    expect(asked[3]).toBeGreaterThanOrEqual(61_500);
    expect(asked[3]).toBeLessThan(62_000);
    await settle(200);
    expect(statuses[statuses.length - 1]).toMatchObject({ quality: "opus", reason: "connection", bitrate: 160_000 });

    player.retryLossless();
    await settle(200);
    expect(lastGrant()[2]).toBe("original");
  });

  it("pauses with the room and silences the music when deafened", async () => {
    player.setVolume(0.4);
    player.setState(room(Date.now() - 1_000));
    await settle();
    const [audio] = FakeAudio.all;
    expect(audio.volume).toBe(0.4);
    player.setDeafened(true);
    expect(audio.volume).toBe(0);
    player.setState(room(null));
    await settle(200);
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(5);
  });
});
