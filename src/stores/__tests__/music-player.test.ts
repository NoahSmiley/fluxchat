import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MusicEntry, RoomMusic } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", () => ({
  getStreamGrant: vi.fn(async (_channel: string, entryId: string, quality: "opus" | "lossless", canOpus: boolean) => {
    const given = canOpus ? quality : "lossless";
    const opus = given === "opus";
    return { url: `http://flux.test/api/music/stream/${entryId}-${given}`, quality: given, codec: opus ? "opus" : "flac", lossless: !opus, bitrate: opus ? 256_000 : 1_000_000 };
  }),
}));
// The room's clock is this computer's (faked) clock in these tests.
vi.mock("@/stores/music/clock.js", () => ({ serverNow: () => Date.now() }));

import * as api from "@/lib/api/index.js";
import { RoomPlayer, matchDb, type PlaybackStatus } from "@/stores/music/player.js";
import { FakeAudioContext, FakeGain, installMediaFakes, routesTo } from "./voice-fakes.js";

/** An audio element as far as the player uses one: it plays exactly as told, on the (fake) clock. */
class FakeAudio {
  static all: FakeAudio[] = [];
  /** Whether these players play Ogg Opus. */
  static opus = true;
  /** Seconds of media lost each time the rate leaves 1, as WebKit's player loses them. */
  static rateCost = 0;
  rateChanges = 0;
  private source = "";
  get src() {
    return this.source;
  }
  /** A new source starts over, paused at its start, as a browser's load does. */
  set src(value: string) {
    this.source = value;
    this.paused = true;
    this.place(0);
  }
  paused = true;
  volume = 1;
  private at = 0;
  private since = 0;
  private rate = 1;
  /** Playing, but standing still: waiting for data. */
  private stillness = false;
  private elapsed() {
    return this.paused || this.stillness ? 0 : ((Date.now() - this.since) / 1000) * this.rate;
  }
  get currentTime() {
    return this.at + this.elapsed();
  }
  /** A seek, as the player makes one. */
  set currentTime(value: number) {
    this.seeks++;
    this.place(value);
  }
  seeks = 0;
  /** Still looking for the place a seek asked for. */
  seeking = false;
  private place(value: number) {
    this.at = value;
    this.since = Date.now();
  }
  get still() {
    return this.stillness;
  }
  set still(value: boolean) {
    this.fold();
    this.stillness = value;
  }
  /** Folds the time played so far into `at`, before the rate or the paused state changes. */
  private fold() {
    this.place(this.at + this.elapsed());
  }
  get playbackRate() {
    return this.rate;
  }
  set playbackRate(value: number) {
    this.fold();
    if (this.rate === 1 && value !== 1) {
      this.rateChanges++;
      this.place(this.at - FakeAudio.rateCost);
    }
    this.rate = value;
  }
  readyState = 4;
  preload = "";
  error = null;
  duration = NaN;
  buffered = { length: 1, start: (_i: number) => 0, end: (_i: number) => 10_000 };
  canPlayType(type: string) {
    return FakeAudio.opus && type.includes("opus") ? "probably" : "";
  }
  played: number[] = [];
  private listeners: Record<string, (() => void)[]> = {};
  constructor() {
    FakeAudio.all.push(this);
  }
  addEventListener(type: string, fn: () => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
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
    if (name === "src") this.source = "";
  }
}

const entry = (id: string, durationMs = 200_000): MusicEntry => ({
  id, source: "library", sourceId: `t-${id}`, title: id, artist: "A", durationMs, addedBy: "u", addedByName: "u",
  quality: { codec: "flac", lossless: true },
});

function room(startedAt: number | null, queue: MusicEntry[] = [], current = entry("a")): RoomMusic {
  return { current: { entry: current, startedAt, pausedAt: startedAt === null ? 5_000 : null, loading: false }, queue, serverTime: Date.now(), requests: false, library: true, share: false };
}

/**
 * A connection slower than the music, for `cycles` of 1.8 s: the file keeps coming, at 60% of real
 * time, and the element stands still for 600 ms of each cycle.
 */
async function slowConnection(audio: FakeAudio, cycles: number) {
  const from = Date.now();
  audio.buffered = { length: 1, start: () => 0, end: () => 1_000 + ((Date.now() - from) / 1000) * 0.6 };
  for (let i = 0; i < cycles; i++) {
    audio.still = true;
    await settle(600);
    audio.still = false;
    await settle(1200);
  }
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
  FakeAudio.opus = true;
  FakeAudio.rateCost = 0;
  RoomPlayer.jumpsOnly = false;
  localStorage.clear();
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
    expect(audio.src).toContain("/api/music/stream/a-opus");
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

  it("jumps when a rate change doesn't close the gap", async () => {
    const started = Date.now() - 10_000;
    player.setState(room(started));
    // Past the first seconds, when the player has learned how long its jumps take and is in step.
    await settle(2500);
    const [audio] = FakeAudio.all;
    expect(audio.playbackRate).toBe(1);
    // A player that plays at its own pace whatever rate it is given.
    Object.defineProperty(audio, "playbackRate", { get: () => 1, set: () => {}, configurable: true });
    const drift = () => audio.currentTime * 1000 - (Date.now() - started);
    audio.currentTime = (Date.now() - started - 150) / 1000;
    await settle(3000);
    expect(drift()).toBeLessThan(-140);
    await settle(1600);
    expect(Math.abs(drift())).toBeLessThan(50);
  });

  it("measures and corrects an element only once a start or a jump has settled", async () => {
    const started = Date.now() - 10_000;
    player.setState(room(started));
    await settle();
    const [audio] = FakeAudio.all;
    // The jump's own first moments: 120 ms off, and left alone until it has settled.
    audio.currentTime = (Date.now() - started + 120) / 1000;
    await settle(600);
    expect(audio.playbackRate).toBe(1);
    await settle(600);
    expect(audio.playbackRate).toBeLessThan(1);
  });

  it("waits for a slow seek to find its place before it judges or corrects it", async () => {
    // A player that can't play Opus: this is about the seek alone, not the slow link's drop to Opus.
    FakeAudio.opus = false;
    const started = Date.now() - 10_000;
    player.setState(room(started));
    await settle();
    const [audio] = FakeAudio.all;
    const drift = () => audio.currentTime * 1000 - (Date.now() - started);
    const asked = vi.mocked(api.getStreamGrant).mock.calls.length;
    // The jump to the room's place takes seven seconds over a slow link: the element waits at its
    // target, and what is loaded doesn't grow meanwhile.
    audio.buffered = { length: 1, start: () => 0, end: () => 20 };
    audio.seeking = true;
    audio.still = true;
    const seeks = audio.seeks;
    await settle(7000);
    expect(audio.seeks).toBe(seeks);
    expect(vi.mocked(api.getStreamGrant).mock.calls.length).toBe(asked);
    audio.seeking = false;
    audio.still = false;
    // Found seven seconds late: the next jump allows for that, and it is in step.
    await settle(6000);
    expect(Math.abs(drift())).toBeLessThan(50);
  });

  it("corrects by jumping only, on a player that pays for each rate change", async () => {
    FakeAudio.rateCost = 0.2;
    const started = Date.now() - 10_000;
    player.setState(room(started));
    await settle(3000);
    const [audio] = FakeAudio.all;
    const drift = () => audio.currentTime * 1000 - (Date.now() - started);
    // Its first nudge cost it 200 ms: it jumped back into step, and changes its rate no more, on
    // this computer from now on.
    expect(RoomPlayer.jumpsOnly).toBe(true);
    expect(localStorage.getItem("flux-music-jumps-only")).toBe("1");
    expect(audio.rateChanges).toBe(1);
    expect(audio.playbackRate).toBe(1);
    expect(Math.abs(drift())).toBeLessThan(20);
    // 40 ms off is left alone; 100 ms off is a jump.
    audio.currentTime = (Date.now() - started - 40) / 1000;
    await settle(4000);
    expect(Math.round(drift())).toBe(-40);
    audio.currentTime = (Date.now() - started - 100) / 1000;
    await settle(1000);
    expect(Math.abs(drift())).toBeLessThan(20);
    expect(audio.rateChanges).toBe(1);
  });

  it("hands over to the preloaded next track at the instant the last ends, without waiting for the server", async () => {
    player.setState(room(Date.now() - 9_500, [entry("b")], entry("a", 10_000)));
    await settle();
    const [current, next] = FakeAudio.all;
    expect(next.src).toContain("/api/music/stream/b-opus");
    expect(next.paused).toBe(true);
    await settle(400);
    expect(next.paused).toBe(true);
    await settle(400);
    expect(next.paused).toBe(false);
    expect(current.src).toBe("");
  });

  it("asks for Opus by default, lossless once chosen, and again when a screen share starts or ends", async () => {
    player.setState(room(Date.now() - 10_000));
    await settle();
    expect(lastGrant()[2]).toBe("opus");
    expect(statuses[statuses.length - 1]).toMatchObject({ codec: "opus", lossless: false, bitrate: 256_000, reason: null });
    player.setLossless(true);
    await settle();
    expect(lastGrant()[2]).toBe("lossless");
    expect(statuses[statuses.length - 1]).toMatchObject({ codec: "flac", lossless: true });
    const asked = vi.mocked(api.getStreamGrant).mock.calls.length;
    player.setState({ ...room(Date.now() - 11_000), share: true });
    await settle();
    expect(vi.mocked(api.getStreamGrant).mock.calls.length).toBe(asked + 1);
    player.setState({ ...room(Date.now() - 12_000), share: false });
    await settle();
    expect(vi.mocked(api.getStreamGrant).mock.calls.length).toBe(asked + 2);
    // An Opus listener has nothing to ask again.
    player.setLossless(false);
    await settle();
    const opusAsked = vi.mocked(api.getStreamGrant).mock.calls.length;
    player.setState({ ...room(Date.now() - 13_000), share: true });
    await settle();
    expect(vi.mocked(api.getStreamGrant).mock.calls.length).toBe(opusAsked);
  });

  it("doesn't take a slow seek for a slow connection", async () => {
    player.setLossless(true);
    player.setState(room(Date.now() - 60_000));
    await settle(1000);
    const [audio] = FakeAudio.all;
    // Four seconds finding its place, the file coming meanwhile; then it plays on.
    const from = Date.now();
    audio.buffered = { length: 1, start: () => 0, end: () => 1_000 + (Date.now() - from) / 1000 };
    audio.seeking = true;
    audio.still = true;
    await settle(4000);
    audio.seeking = false;
    audio.still = false;
    await settle(8000);
    expect(vi.mocked(api.getStreamGrant).mock.calls.every((c) => c[2] === "lossless")).toBe(true);
  });

  it("drops a lossless listener to Opus when their connection is slower than the music", async () => {
    const started = Date.now() - 60_000;
    player.setLossless(true);
    player.setState(room(started));
    await settle(1000);
    const [audio] = FakeAudio.all;
    await slowConnection(audio, 4);
    // Not judged before ten seconds of play.
    expect(lastGrant()[2]).toBe("lossless");
    await slowConnection(audio, 2);
    expect(lastGrant()[2]).toBe("opus");
    await settle(200);
    expect(statuses[statuses.length - 1]).toMatchObject({ codec: "opus", reason: "connection", bitrate: 256_000 });
    // The Opus copy plays from where the room is, like any file.
    const opus = FakeAudio.all[FakeAudio.all.length - 1];
    expect(opus.src).toContain("a-opus");
    expect(Math.abs(opus.currentTime * 1000 - (Date.now() - started))).toBeLessThan(100);

    player.retryLossless();
    await settle(200);
    expect(lastGrant()[2]).toBe("lossless");
  });

  it("plays each track at its volume matching gain, its album's in album order, as the server sends them", async () => {
    const song = (id: string, gain?: number, albumId?: string, albumGain?: number) => ({ ...entry(id), gain, albumId, albumGain });
    expect(matchDb(song("a", -6), null, null, true)).toBe(-6);
    expect(matchDb(song("a", -6, "al", -9), null, song("b", -3, "al", -9), true)).toBe(-9);
    expect(matchDb(song("a", -6, "al", -9), song("z", -1, "other"), song("b", -3, "elsewhere"), true)).toBe(-6);
    // Turned up, as far as the server found its peak allows; never past +12 dB whatever comes.
    expect(matchDb(song("a", 4), null, null, true)).toBe(4);
    expect(matchDb(song("a", 52), null, null, true)).toBe(12);
    expect(matchDb(song("a"), null, null, true)).toBeNull();
    // An older server's gains (to -18 LUFS, no peak known) only ever turn a track down.
    expect(matchDb(song("a", 4), null, null, false)).toBe(0);
    expect(matchDb(song("a", -6), null, null, false)).toBe(-6);
    player.setVolume(0.5);
    player.setState({ ...room(Date.now() - 1_000, [song("b", -3, "al", -9)], song("a", -6, "al", -9)), peakSafeGains: true });
    await settle();
    const [current, next] = FakeAudio.all;
    expect(current.volume).toBeCloseTo(0.5 * 0.355, 3);
    expect(next.volume).toBeCloseTo(0.5 * 0.355, 3);
    expect(statuses[statuses.length - 1]?.matchDb).toBe(-9);
    // Off, every track plays as it is.
    player.setMatching(false);
    expect(current.volume).toBe(0.5);
    expect(statuses[statuses.length - 1]?.matchDb).toBeNull();
  });

  it("takes a gain that comes once the track is measured, on the track already loaded", async () => {
    const song = { ...entry("a"), gain: undefined };
    player.setVolume(0.5);
    player.setState({ ...room(Date.now() - 1_000, [], song), peakSafeGains: true });
    await settle();
    const [audio] = FakeAudio.all;
    expect(audio.volume).toBe(0.5);
    player.setState({ ...room(Date.now() - 1_000, [], { ...song, gain: -6 }), peakSafeGains: true });
    expect(FakeAudio.all).toHaveLength(1);
    expect(audio.volume).toBeCloseTo(0.5 * 0.501, 3);
  });

  it("plays under the call's output volume, the music volume a mix on top, silent while deafened", async () => {
    player.setVolume(0.8);
    player.setMaster(0.5);
    player.setState({ ...room(Date.now() - 1_000, [], { ...entry("a"), gain: -6 }), peakSafeGains: true });
    await settle();
    const [audio] = FakeAudio.all;
    expect(audio.volume).toBeCloseTo(0.5 * 0.8 * 0.501, 3);
    // The output volume moves the music with it; the music volume still moves it alone.
    player.setMaster(1);
    expect(audio.volume).toBeCloseTo(0.8 * 0.501, 3);
    player.setVolume(0.4);
    expect(audio.volume).toBeCloseTo(0.4 * 0.501, 3);
    // Deafened, the call's level is 0.
    player.setMaster(0);
    expect(audio.volume).toBe(0);
  });

  it("keeps the original on a player that can't play Opus", async () => {
    FakeAudio.opus = false;
    player.setLossless(true);
    player.setState(room(Date.now() - 60_000));
    await settle(1000);
    const [audio] = FakeAudio.all;
    await slowConnection(audio, 8);
    expect(vi.mocked(api.getStreamGrant).mock.calls.every((c) => c[2] === "lossless" && c[3] === false)).toBe(true);
  });

  it("doesn't take the end of a track, loaded to its end, for a connection that can't keep up", async () => {
    // A 30 s track, 14 s in, its file loaded to the end; then its last seconds play out.
    const started = Date.now() - 14_000;
    player.setLossless(true);
    player.setState(room(started, [], entry("a", 30_000)));
    await settle();
    const [audio] = FakeAudio.all;
    audio.duration = 30;
    audio.buffered = { length: 1, start: () => 0, end: () => 30 };
    await settle(15_500);
    expect(Date.now() - started).toBeGreaterThan(29_000);
    expect(vi.mocked(api.getStreamGrant).mock.calls.every((c) => c[2] === "lossless")).toBe(true);
  });

  it("asks again for a stream that broke, and plays on from where the room is", async () => {
    const started = Date.now() - 20_000;
    player.setState(room(started));
    await settle(1000);
    const [audio] = FakeAudio.all;
    const asked = vi.mocked(api.getStreamGrant).mock.calls.length;
    audio.emit("error");
    await settle(1200);
    expect(vi.mocked(api.getStreamGrant).mock.calls.length).toBe(asked + 1);
    expect(audio.paused).toBe(false);
    expect(Math.abs(audio.currentTime * 1000 - (Date.now() - started))).toBeLessThan(100);
  });

  it("asks again for a stream that stopped coming, and takes it for no slow connection", async () => {
    player.setState(room(Date.now() - 20_000));
    await settle(1000);
    const [audio] = FakeAudio.all;
    const asked = vi.mocked(api.getStreamGrant).mock.calls.length;
    // Playing, with nothing more coming: the server went away mid-stream.
    audio.buffered = { length: 1, start: () => 0, end: () => 25 };
    audio.still = true;
    await settle(4000);
    expect(vi.mocked(api.getStreamGrant).mock.calls.length).toBe(asked);
    await settle(3000);
    expect(vi.mocked(api.getStreamGrant).mock.calls.length).toBe(asked + 1);
    expect(lastGrant()[2]).toBe("opus");
  });

  it("pauses with the room and silences the music when deafened", async () => {
    player.setVolume(0.4);
    player.setState(room(Date.now() - 1_000));
    await settle();
    const [audio] = FakeAudio.all;
    expect(audio.volume).toBe(0.4);
    player.setMaster(0);
    expect(audio.volume).toBe(0);
    player.setState(room(null));
    await settle(200);
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(5);
  });
});

describe("RoomPlayer through Web Audio", () => {
  let ctx: FakeAudioContext;
  /** Each element's gain node, the one its source feeds on the way to the output. */
  const gainOf = (audio: FakeAudio) => {
    const source = ctx.sources.find((node) => (node as unknown as { mediaElement: unknown }).mediaElement === audio)!;
    return [...source.outputs][0] as FakeGain;
  };

  beforeEach(() => {
    player.dispose();
    // The app's AudioContext is made on first use, from these fakes.
    installMediaFakes();
    player = new RoomPlayer("vc", (s) => statuses.push(s));
  });

  it("turns a quiet track up and plays the output volume past 100%, which an element's volume can't", async () => {
    player.setVolume(1);
    player.setMaster(1.5);
    player.setState({ ...room(Date.now() - 1_000, [], { ...entry("a"), gain: 6 }), peakSafeGains: true });
    await settle();
    const [audio] = FakeAudio.all;
    ctx = FakeAudioContext.created[0];
    // Fetched with CORS, so Web Audio may hear it; the element itself stays at full volume.
    expect((audio as unknown as { crossOrigin: string }).crossOrigin).toBe("anonymous");
    expect(routesTo(ctx.sources[0], ctx.destination)).toBe(true);
    expect(gainOf(audio).gain.value).toBeCloseTo(1.5 * 1.995, 2);
    expect(audio.volume).toBe(1);
  });

  it("glides to a new level while the music plays, so a change never clicks", async () => {
    player.setVolume(0.5);
    player.setState({ ...room(Date.now() - 1_000), peakSafeGains: true });
    await settle();
    const [audio] = FakeAudio.all;
    ctx = FakeAudioContext.created[0];
    const gain = gainOf(audio).gain;
    expect(audio.paused).toBe(false);
    player.setMaster(0.25);
    player.setMaster(0);
    expect(gain.glides).toEqual([0.125, 0]);
    expect(gain.value).toBe(0);
  });

  it("keeps the audio awake while the room plays or is about to, and lets it sleep once paused", async () => {
    player.setState(room(Date.now() + 800));
    await settle();
    const app = FakeAudioContext.created[0];
    expect(app.resume).toHaveBeenCalled();
    expect(app.state).toBe("running");
    player.setState(room(null));
    await settle(2_500);
    expect(app.state).toBe("suspended");
  });
});
