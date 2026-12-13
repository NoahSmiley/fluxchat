import * as api from "@/lib/api/index.js";
import { holdAudio } from "@/lib/audioContext.js";
import { playsOnOutput } from "@/lib/audioOutput.js";
import { dbg } from "@/lib/debug.js";
import { ElementGain } from "@/lib/elementGain.js";
import type { MusicCurrent, MusicEntry, RoomMusic, StreamGrant } from "@/types/shared.js";
import { serverNow } from "./clock.js";
import { cantKeepUp, correction, median, roomPosition, type Check } from "./sync.js";

/** What this listener is hearing, for the Now playing panel. */
export interface PlaybackStatus {
  /** The stream: `opus`, `flac`, or a lossy original's codec. */
  codec: string | null;
  lossless: boolean;
  bitrate: number | null;
  /** Why it is Opus though this listener chose lossless. */
  reason: "connection" | "budget" | "share" | null;
  /** Waiting for audio that should be playing. */
  buffering: boolean;
  /** The gain volume matching plays the track at, in dB; null while it is off or unknown. */
  matchDb: number | null;
}

/** The most volume matching turns a track up (the server's limit too, crate::music::loudness). */
const MAX_BOOST_DB = 12;

/**
 * Volume matching's gain for a track, in dB: its own, or its album's when it plays among its
 * album's tracks (the one before or after it), as the server sends them, the same for everyone in
 * the room. The server's (`peakSafe`) bring every track to -14 LUFS, turned up only while its true
 * peak stays under -1 dBTP and 12 dB at most, never so it clips; an older server's (to -18 LUFS, no
 * peak known) only ever turn a track down. Nothing ever limits or compresses: it is one multiplier.
 */
export function matchDb(entry: MusicEntry, before: MusicEntry | null, after: MusicEntry | null, peakSafe: boolean): number | null {
  const inAlbum = !!entry.albumId && (before?.albumId === entry.albumId || after?.albumId === entry.albumId);
  const db = inAlbum ? entry.albumGain ?? entry.gain : entry.gain;
  return db == null ? null : Math.min(peakSafe ? MAX_BOOST_DB : 0, db);
}

const TICK_MS = 200;
/** How long a rate correction may take before the player jumps instead. */
const NUDGE_PATIENCE_MS = 4000;
/** After a start or a jump, the element settles this long before it is measured or corrected. */
const SETTLE_MS = 800;
/**
 * A rate change that moves the element this far from where the rate should take it is one this
 * player pays for: WebKit, leaving rate 1, stalls about 200 ms each time. Such a player corrects by
 * jumping only, when off by more than JUMP_ONLY_MS, and at most every JUMP_GAP_MS.
 */
const RATE_COST_MS = 80;
const JUMP_ONLY_MS = 60;
const JUMP_GAP_MS = 3000;
/** Where a computer remembers that its player corrects by jumping only (it is the engine's nature). */
const JUMPS_ONLY_KEY = "flux-music-jumps-only";

function rememberedJumpsOnly(): boolean {
  try {
    return localStorage.getItem(JUMPS_ONLY_KEY) === "1";
  } catch {
    return false;
  }
}
/**
 * The most a start's lead may be (play() to sound), and a seek's: over a slow link a seek in an Ogg
 * file (no index, so the browser bisects it, a request a step) takes seconds; 6 to 9 at 480 kbps.
 */
const MAX_LEAD_MS = { start: 600, seek: 10_000 };
/** What a seek is first assumed to take. */
const SEEK_LEAD_MS = 40;
/** A check finds the element fed while what is loaded of it grew within this long. */
const FED_MS = 2000;
/** Checks kept for the keep-up rule: twenty seconds' worth. */
const CHECKS_KEPT = 100;
/** An element that stands still this long is asked for again: with nothing coming, or at all. */
const STILL_MS = 5000;
const STILL_FED_MS = 10_000;
/** A seek still finding its place is left this long before its stream is asked for again. */
const SEEK_LIMIT_MS = 20_000;
/** Asking again for a stream that broke, or a grant that failed: this often, up to this many times. */
const RETRY_MS = [1000, 2000, 4000, 5000];
const MAX_RETRIES = 12;

/** Whether this player plays the server's Opus copies (Ogg; WebKit only from Safari 18.4). */
function canPlayOpus(audio: HTMLAudioElement): boolean {
  return audio.canPlayType('audio/ogg; codecs="opus"') !== "";
}

/** One track's audio element, the stream it plays, and the gain it plays at. */
class Slot {
  readonly audio = new Audio();
  /** Through Web Audio: one multiplier, the listener's volumes times the track's gain. */
  readonly out = new ElementGain(this.audio, 0);
  grant: StreamGrant | null = null;
  drifts: number[] = [];
  correcting = false;
  /** A rate correction under way: the drift it started from, when, and at what rate. */
  nudging: { drift: number; since: number; rate: number } | null = null;
  /** performance.now() of its last start or jump; null while it is paused. */
  since: number | null = null;
  /** The checks of it while playing (CHECKS_KEPT), and what the last one saw. */
  checks: Check[] = [];
  lastPosition: number | null = null;
  lastCheckAt = 0;
  /** How much of it is loaded (seconds, all ranges), and when that last grew. */
  loaded = 0;
  fedAt = 0;
  /** performance.now() since when it has stood still while it should play. */
  stillSince: number | null = null;
  /** Asking for its stream again, after a wait. */
  retrying = false;
  /** Lead to learn from once it has played a moment: "start" or "seek". */
  learning: { kind: "start" | "seek"; at: number } | null = null;
  retries = 0;
  disposed = false;
  startTimer: ReturnType<typeof setTimeout> | null = null;

  /** Its entry as the room last sent it (its gain may come once it is measured). */
  constructor(public entry: MusicEntry) {
    this.audio.preload = "auto";
  }

  /** Seconds of the track loaded, in all its ranges: it grows only while data comes. */
  loadedSeconds(): number {
    const { buffered } = this.audio;
    let total = 0;
    for (let i = 0; i < buffered.length; i++) total += buffered.end(i) - buffered.start(i);
    return total;
  }

  /**
   * A start or a jump: it settles before it is corrected, and its first move is no measure. Standing
   * still goes on counting: a jump doesn't mend a stream that stopped.
   */
  restarted(kind: "start" | "seek") {
    const now = performance.now();
    this.since = now;
    this.drifts = [];
    this.learning = { kind, at: now };
    this.lastPosition = null;
  }

  dispose() {
    this.disposed = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    this.out.dispose();
  }
}

/**
 * Plays a voice room's music on this computer, in step with everyone else in the room: the server
 * says when each track's position 0 plays (in its own time, `clock.ts`), and every TICK_MS the
 * player compares its element with that and seeks or nudges its rate (`sync.ts`). The next track
 * waits preloaded, so a hand-over is gapless. A lossless stream that can't keep up on this
 * connection drops to Opus for this listener only.
 *
 * Each track plays at the call's level (the output volume, 0 while deafened) times the music
 * volume times its volume matching gain: one multiplier on the decoded stream, applied in Web Audio
 * (`ElementGain`), so a lossless stream stays the file's own samples, scaled.
 */
export class RoomPlayer {
  private music: RoomMusic | null = null;
  private current: Slot | null = null;
  private next: Slot | null = null;
  private readonly timer: ReturnType<typeof setInterval>;
  /** The music volume (0 to 1). */
  private volume = 0.5;
  /** The call's level (voice/output-level.ts): the output volume, 0 while deafened. */
  private master = 1;
  /** Volume matching (Settings, Room music): on unless this listener turned it off. */
  private matching = true;
  /** The room's gains are volume matching's, safe to turn a track up by (RoomMusic.peakSafeGains). */
  private peakSafe = false;
  /** Holds the AudioContext awake while the room's music plays or is about to start. */
  private awake: (() => void) | null = null;
  /** This listener chose lossless (the Lossless switch). */
  private wantsLossless = false;
  /** Their connection couldn't carry lossless: Opus until they try again. */
  private fellBack = false;
  /** Whether a screen share was live, as last told: lossless listeners ask again when it changes. */
  private share = false;
  /** The track before the current one, for album order. */
  private before: MusicEntry | null = null;
  /**
   * Rate changes cost this computer's player (see RATE_COST_MS): it corrects by jumping only. It is
   * the engine's nature, so it is learned once, for every room, and remembered.
   */
  static jumpsOnly = rememberedJumpsOnly();
  /** How long this computer takes from play() to sound, and a seek, learned from the drift after each. */
  private startLeadMs = 60;
  private seekLeadMs = SEEK_LEAD_MS;
  private lastStatus = "";

  constructor(
    private readonly channelId: string,
    private readonly report: (status: PlaybackStatus) => void,
  ) {
    this.timer = setInterval(() => this.tick(true), TICK_MS);
  }

  setState(music: RoomMusic) {
    this.music = music;
    const current = music.current;
    const shareChanged = !!music.share !== this.share;
    this.share = !!music.share;
    this.peakSafe = !!music.peakSafeGains;
    if (!current) {
      this.drop("current");
      this.drop("next");
      this.status();
      return;
    }
    if (this.current?.entry.id !== current.entry.id) {
      if (this.current) this.before = this.current.entry;
      if (this.next?.entry.id === current.entry.id) {
        this.current?.dispose();
        this.current = this.next;
        this.next = null;
      } else {
        this.drop("current");
        // A track still waiting for its audio (a YouTube fetch) is loaded once it is there.
        if (!current.loading) this.current = this.load(current.entry);
      }
    }
    const upcoming = music.queue[0];
    if (!upcoming) this.drop("next");
    else if (this.next?.entry.id !== upcoming.id) {
      this.drop("next");
      this.next = this.load(upcoming);
    }
    // The room's latest word on the entries playing: a gain comes once a track is measured.
    if (this.current?.entry.id === current.entry.id) this.current.entry = current.entry;
    if (upcoming && this.next?.entry.id === upcoming.id) this.next.entry = upcoming;
    this.applyVolume();
    // A share that started or ended changes what a lossless listener is given.
    if (shareChanged && this.wantsLossless && !this.fellBack) {
      this.reload();
      return;
    }
    this.tick();
  }

  /** The Lossless switch: CD-quality FLAC when the room's upload allows it, else Opus 256. */
  setLossless(lossless: boolean) {
    if (lossless === this.wantsLossless) return;
    this.wantsLossless = lossless;
    this.fellBack = false;
    this.reload();
  }

  /** The music volume, on top of the call's level. */
  setVolume(volume: number) {
    this.volume = volume;
    this.applyVolume();
  }

  /** The call's level: the output volume (0 to 2), or 0 while deafened. */
  setMaster(level: number) {
    // The voice store changes often (who speaks); only a new level moves anything.
    if (level === this.master) return;
    this.master = level;
    this.applyVolume();
  }

  /** Volume matching on or off: each track at its gain, or as it is. */
  setMatching(on: boolean) {
    this.matching = on;
    this.applyVolume();
    this.status();
  }

  /** Tries lossless again after this connection couldn't carry it. */
  retryLossless() {
    if (!this.fellBack) return;
    this.fellBack = false;
    this.reload();
  }

  dispose() {
    clearInterval(this.timer);
    this.drop("current");
    this.drop("next");
    this.keepAwake(false);
  }

  /** The gain volume matching gives `slot`'s track, in dB (null: none). */
  private matchDb(slot: Slot): number | null {
    if (!this.matching) return null;
    const queue = this.music?.queue ?? [];
    const before = slot === this.current ? this.before : this.current?.entry ?? null;
    const after = slot === this.current ? queue[0] ?? null : queue[1] ?? null;
    return matchDb(slot.entry, before, after, this.peakSafe);
  }

  /** The call's level times the music volume, times each track's volume matching gain. */
  private applyVolume() {
    for (const slot of [this.current, this.next]) {
      if (!slot) continue;
      slot.out.set(this.master * this.volume * 10 ** ((this.matchDb(slot) ?? 0) / 20));
    }
  }

  /**
   * While the room's music plays or is about to start, the AudioContext is kept awake, so a start
   * at its instant never waits for the context to wake.
   */
  private keepAwake(on: boolean) {
    if (on) this.awake ??= holdAudio();
    else {
      this.awake?.();
      this.awake = null;
    }
  }

  private drop(which: "current" | "next") {
    this[which]?.dispose();
    this[which] = null;
  }

  /** A slot for `entry`, asking the server for its stream. */
  private load(entry: MusicEntry): Slot {
    const slot = new Slot(entry);
    slot.audio.addEventListener("playing", () => {
      slot.retries = 0;
    });
    slot.audio.addEventListener("error", () => this.retry(slot, `stream failed: ${slot.audio.error?.message || slot.audio.error?.code}`));
    void this.grant(slot);
    return slot;
  }

  private async grant(slot: Slot) {
    const quality = this.wantsLossless && !this.fellBack ? "lossless" : "opus";
    try {
      const grant = await api.getStreamGrant(this.channelId, slot.entry.id, quality, canPlayOpus(slot.audio));
      if (slot.disposed) return;
      slot.grant = grant;
      slot.audio.src = grant.url;
      this.applyVolume();
      this.status();
      this.tick();
    } catch (e) {
      this.retry(slot, `no stream: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * A stream that broke, or a grant that failed (the server restarting, a URL that ran out): asked
   * for again, sooner first, while its track is up.
   */
  private retry(slot: Slot, why: string) {
    if (slot.disposed || slot.retrying || slot.retries >= MAX_RETRIES) return;
    const wait = RETRY_MS[Math.min(slot.retries, RETRY_MS.length - 1)];
    slot.retries++;
    slot.retrying = true;
    dbg("music", `${slot.entry.title}: ${why}; again in ${wait} ms`);
    setTimeout(() => {
      slot.retrying = false;
      if (slot.disposed) return;
      slot.grant = null;
      slot.audio.pause();
      void this.grant(slot);
    }, wait);
  }

  /** Starts the current and next streams afresh (a quality change). */
  private reload() {
    const music = this.music;
    this.drop("current");
    this.drop("next");
    if (music) this.setState(music);
  }

  /** `timer`: the regular check, which also watches the element's health. */
  private tick(timer = false) {
    const music = this.music;
    const slot = this.current;
    this.keepAwake(!!music?.current && roomPosition(music.current, serverNow()) !== null);
    if (!music?.current || !slot || slot.disposed) return;
    const position = roomPosition(music.current, serverNow());
    // The track is over: the next one starts at its end. The server says so within a quarter
    // second; a preloaded next track starts on time without waiting for that.
    if (position !== null && position >= music.current.entry.durationMs) {
      const upcoming = music.queue[0];
      if (upcoming && this.next?.entry.id === upcoming.id && this.next.grant) {
        const handover: MusicCurrent = { entry: upcoming, startedAt: music.current.startedAt! + music.current.entry.durationMs, pausedAt: null, loading: false };
        this.setState({ ...music, current: handover, queue: music.queue.slice(1) });
        return;
      }
      slot.audio.pause();
      this.status();
      return;
    }
    if (position === null) {
      if (!slot.audio.paused) slot.audio.pause();
      slot.since = null;
      const paused = music.current.pausedAt;
      if (paused != null && slot.grant && slot.audio.readyState > 0 && Math.abs(slot.audio.currentTime * 1000 - paused) > 300) {
        slot.audio.currentTime = paused / 1000;
      }
      this.status();
      return;
    }
    if (!slot.grant) return;
    if (position < 0) {
      this.waitForStart(slot, -position);
      return;
    }
    if (slot.audio.paused) {
      this.startAt(slot, position);
      return;
    }
    if (timer && this.check(slot)) return;
    this.follow(slot, position);
    if (timer) this.checkKeepUp(slot, position);
    this.status();
  }

  /** Holds the element at its start until the scheduled instant, then plays it then. */
  private waitForStart(slot: Slot, inMs: number) {
    if (!slot.audio.paused) slot.audio.pause();
    if (slot.audio.currentTime !== 0 && slot.audio.readyState > 0) slot.audio.currentTime = 0;
    if (slot.startTimer || inMs > TICK_MS + this.startLeadMs) return;
    slot.startTimer = setTimeout(() => {
      slot.startTimer = null;
      if (slot.disposed || slot !== this.current) return;
      slot.audio.playbackRate = 1;
      slot.restarted("start");
      void playsOnOutput(slot.audio).play().catch((e) => dbg("music", "play() failed", e));
    }, Math.max(0, inMs - this.startLeadMs));
  }

  /**
   * One check of a playing element: did it move since the last one, and is its data still coming?
   * One that stood still too long (the server went away, the connection dropped) is asked for again
   * and plays on from where the room is; true when it was.
   */
  private check(slot: Slot): boolean {
    const now = performance.now();
    const position = slot.audio.currentTime;
    const loaded = slot.loadedSeconds();
    if (loaded > slot.loaded + 0.01) slot.fedAt = now;
    slot.loaded = loaded;
    const fed = now - slot.fedAt < FED_MS;
    if (slot.lastPosition !== null) {
      const due = ((now - slot.lastCheckAt) / 1000) * slot.audio.playbackRate;
      const moved = position - slot.lastPosition > due / 2;
      // A seek finding its place says nothing about the connection: it isn't counted.
      if (!slot.audio.seeking) slot.checks = [...slot.checks.slice(1 - CHECKS_KEPT), { moved, fed }];
      slot.stillSince = moved ? null : slot.stillSince ?? slot.lastCheckAt;
    }
    slot.lastPosition = position;
    slot.lastCheckAt = now;
    const limit = slot.audio.seeking ? SEEK_LIMIT_MS : fed ? STILL_FED_MS : STILL_MS;
    if (slot.stillSince !== null && now - slot.stillSince > limit) {
      slot.stillSince = null;
      this.retry(slot, "it stopped playing");
      return true;
    }
    return false;
  }

  /** Starts mid-track (a join, a resume, a seek), ahead by what a seek takes here. */
  private startAt(slot: Slot, positionMs: number) {
    slot.audio.currentTime = (positionMs + this.seekLeadMs) / 1000;
    slot.audio.playbackRate = 1;
    slot.restarted("seek");
    void playsOnOutput(slot.audio).play().catch((e) => dbg("music", "play() failed", e));
  }

  /** Keeps a playing element on the room's timeline. */
  private follow(slot: Slot, positionMs: number) {
    const drift = slot.audio.currentTime * 1000 - positionMs;
    slot.drifts = [...slot.drifts.slice(-2), drift];
    const settled = median(slot.drifts);
    const now = performance.now();
    // Right after a start or a jump the element is still settling. Once it has, its readings say
    // how late this computer starts, and only then is it corrected.
    if (slot.learning) {
      // A seek still looking for its place (seconds, over a slow link) says nothing yet.
      if (slot.audio.seeking) {
        slot.drifts = [];
        return;
      }
      if (now - slot.learning.at < SETTLE_MS || slot.drifts.length < 3) return;
      const kind = slot.learning.kind;
      const lead = kind === "start" ? "startLeadMs" : "seekLeadMs";
      this[lead] = Math.min(MAX_LEAD_MS[kind], Math.max(0, this[lead] - settled));
      slot.learning = null;
    }
    if (RoomPlayer.jumpsOnly) {
      if (slot.audio.playbackRate !== 1) slot.audio.playbackRate = 1;
      // Far off it jumps at once; a little off, no more often than every JUMP_GAP_MS.
      const far = correction(settled, false).seek;
      if (far || (Math.abs(settled) > JUMP_ONLY_MS && now - (slot.since ?? 0) > JUMP_GAP_MS)) this.startAt(slot, positionMs);
      return;
    }
    const fix = correction(settled, slot.correcting);
    if (fix.correcting && !slot.correcting) slot.nudging = { drift: settled, since: now, rate: fix.rate };
    if (!fix.correcting) slot.nudging = null;
    slot.correcting = fix.correcting;
    const nudge = slot.nudging;
    if (nudge && now - nudge.since < 1500) {
      // Where the rate should have taken the element by now, against where it is.
      const expected = nudge.drift + (nudge.rate - 1) * (now - nudge.since);
      if (Math.abs(settled - expected) > RATE_COST_MS) {
        dbg("music", `A rate change cost ${Math.round(Math.abs(settled - expected))} ms here: jumps only from now on`);
        RoomPlayer.jumpsOnly = true;
        try {
          localStorage.setItem(JUMPS_ONLY_KEY, "1");
        } catch {
          // Learned again on the next run.
        }
        slot.nudging = null;
        slot.correcting = false;
        this.startAt(slot, positionMs);
        return;
      }
    }
    // A rate change that hasn't closed even a third of the gap in a few seconds (a player that
    // ignores it, or one that keeps stalling) gets a jump instead.
    const stuck = !!nudge && now - nudge.since > NUDGE_PATIENCE_MS && Math.abs(settled) > Math.abs(nudge.drift) * (2 / 3);
    if (fix.seek || stuck) {
      slot.nudging = null;
      this.startAt(slot, positionMs);
      return;
    }
    if (slot.audio.playbackRate !== fix.rate) slot.audio.playbackRate = fix.rate;
  }

  /** A lossless stream that can't keep up on this connection drops to Opus, for this listener only. */
  private checkKeepUp(slot: Slot, positionMs: number) {
    if (slot.grant?.quality !== "lossless" || !slot.grant.lossless || !canPlayOpus(slot.audio)) return;
    if (!cantKeepUp(slot.checks, 1000 / TICK_MS)) return;
    dbg("music", `Lossless can't keep up at ${Math.round(positionMs)} ms: Opus from here`);
    this.fellBack = true;
    // Seeks were slow on the file this connection couldn't carry; the Opus copy is learned afresh.
    this.seekLeadMs = SEEK_LEAD_MS;
    this.reload();
  }

  private status() {
    const grant = this.current?.grant ?? null;
    const status: PlaybackStatus = {
      codec: grant?.codec ?? null,
      lossless: grant?.lossless ?? false,
      bitrate: grant?.bitrate ?? null,
      reason: grant?.quality === "opus" && this.wantsLossless ? (grant.reason ?? (this.fellBack ? "connection" : null)) : null,
      buffering: !!this.current && !this.current.audio.paused && this.current.audio.readyState < 3,
      matchDb: this.current ? this.matchDb(this.current) : null,
    };
    const key = JSON.stringify(status);
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.report(status);
  }

  /** For measurements: what the current element plays, in track ms, and the room's position. */
  probe(): { entryId: string; mediaMs: number; roomMs: number | null; rate: number; paused: boolean } | null {
    const slot = this.current;
    if (!slot || !this.music?.current) return null;
    return {
      entryId: slot.entry.id,
      mediaMs: slot.audio.currentTime * 1000,
      roomMs: roomPosition(this.music.current, serverNow()),
      rate: slot.audio.playbackRate,
      paused: slot.audio.paused,
    };
  }
}
