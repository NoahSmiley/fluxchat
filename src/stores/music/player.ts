import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import type { MusicCurrent, MusicEntry, RoomMusic, StreamGrant } from "@/types/shared.js";
import { serverNow } from "./clock.js";
import { cantKeepUp, correction, median, roomPosition } from "./sync.js";

/** What this listener is hearing, for the Now playing panel. */
export interface PlaybackStatus {
  /** The stream: the original file or Opus, and why Opus when it wasn't asked for. */
  quality: "original" | "opus" | null;
  reason: "connection" | "budget" | null;
  bitrate: number | null;
  /** Waiting for audio that should be playing. */
  buffering: boolean;
}

const TICK_MS = 200;
/** Opus is asked for a moment ahead of the room, as Jellyfin needs that long to start it. */
const OPUS_LEAD_MS = 1500;
const MAX_RETRIES = 3;

/** One track's audio element and the stream it plays. */
class Slot {
  readonly audio = new Audio();
  grant: StreamGrant | null = null;
  /** Where the stream's own time 0 sits in the track. */
  mediaStartMs = 0;
  stalls: number[] = [];
  drifts: number[] = [];
  correcting = false;
  /** performance.now() when it last started playing, for the keep-up check. */
  playingSince: number | null = null;
  /** Lead to learn from once it has played a moment: "start" or "seek". */
  learning: { kind: "start" | "seek"; at: number } | null = null;
  retries = 0;
  disposed = false;
  startTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly entry: MusicEntry) {
    this.audio.preload = "auto";
  }

  /** Media time in ms of the track's position. */
  mediaPosition(): number {
    return this.audio.currentTime * 1000 + this.mediaStartMs;
  }

  bufferedAheadMs(): number {
    const { buffered, currentTime } = this.audio;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= currentTime + 0.05 && currentTime <= buffered.end(i)) return (buffered.end(i) - currentTime) * 1000;
    }
    return 0;
  }

  dispose() {
    this.disposed = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
  }
}

/**
 * Plays a voice room's music on this computer, in step with everyone else in the room: the server
 * says when each track's position 0 plays (in its own time, `clock.ts`), and every TICK_MS the
 * player compares its element with that and seeks or nudges its rate (`sync.ts`). The next track
 * waits preloaded, so a hand-over is gapless. A lossless stream that can't keep up on this
 * connection drops to Opus for this listener only.
 */
export class RoomPlayer {
  private music: RoomMusic | null = null;
  private current: Slot | null = null;
  private next: Slot | null = null;
  private readonly timer: ReturnType<typeof setInterval>;
  private volume = 0.5;
  private deafened = false;
  /** This listener dropped to Opus on this connection. */
  private prefersOpus = false;
  /** How long this computer takes from play() to sound, learned from the drift after starts. */
  private startLeadMs = 60;
  private seekLeadMs = 40;
  private lastStatus = "";

  constructor(
    private readonly channelId: string,
    private readonly report: (status: PlaybackStatus) => void,
  ) {
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  setState(music: RoomMusic) {
    this.music = music;
    const current = music.current;
    if (!current) {
      this.drop("current");
      this.drop("next");
      this.status();
      return;
    }
    if (this.current?.entry.id !== current.entry.id) {
      if (this.next?.entry.id === current.entry.id) {
        this.current?.dispose();
        this.current = this.next;
        this.next = null;
      } else {
        this.drop("current");
        this.current = this.load(current.entry, roomPosition(current, serverNow()) ?? current.pausedAt ?? 0);
      }
    }
    const upcoming = music.queue[0];
    if (!upcoming) this.drop("next");
    else if (this.next?.entry.id !== upcoming.id) {
      this.drop("next");
      this.next = this.load(upcoming, 0);
    }
    this.tick();
  }

  setVolume(volume: number) {
    this.volume = volume;
    this.applyVolume();
  }

  setDeafened(deafened: boolean) {
    this.deafened = deafened;
    this.applyVolume();
  }

  /** Tries the original file again after a drop to Opus. */
  retryLossless() {
    if (!this.prefersOpus) return;
    this.prefersOpus = false;
    this.reload();
  }

  dispose() {
    clearInterval(this.timer);
    this.drop("current");
    this.drop("next");
  }

  private applyVolume() {
    for (const slot of [this.current, this.next]) if (slot) slot.audio.volume = this.deafened ? 0 : this.volume;
  }

  private drop(which: "current" | "next") {
    this[which]?.dispose();
    this[which] = null;
  }

  /** A slot for `entry`, asking the server for a stream at about `atMs`. */
  private load(entry: MusicEntry, atMs: number): Slot {
    const slot = new Slot(entry);
    slot.audio.volume = this.deafened ? 0 : this.volume;
    slot.audio.addEventListener("waiting", () => {
      if (slot === this.current && slot.playingSince !== null) slot.stalls.push(Date.now());
    });
    slot.audio.addEventListener("playing", () => {
      slot.playingSince ??= performance.now();
    });
    slot.audio.addEventListener("error", () => this.failed(slot));
    void this.grant(slot, atMs);
    return slot;
  }

  private async grant(slot: Slot, atMs: number) {
    const opus = this.prefersOpus && slot.entry.source === "library";
    // Opus mid-track starts a moment ahead of the room; from the top it starts at 0.
    const startMs = opus && atMs > 0 ? Math.round(atMs + OPUS_LEAD_MS) : 0;
    try {
      const grant = await api.getStreamGrant(this.channelId, slot.entry.id, opus ? "opus" : "original", startMs);
      if (slot.disposed) return;
      slot.grant = grant;
      slot.mediaStartMs = grant.quality === "opus" ? grant.startMs : 0;
      slot.audio.src = grant.url;
      this.status();
      this.tick();
    } catch (e) {
      dbg("music", `No stream for ${slot.entry.title}`, e);
    }
  }

  /** A stream that broke (the server restarted, the URL ran out): asked for again a few times. */
  private failed(slot: Slot) {
    if (slot.disposed || slot.retries >= MAX_RETRIES) return;
    slot.retries++;
    dbg("music", `Stream of ${slot.entry.title} failed: ${slot.audio.error?.message ?? slot.audio.error?.code}`);
    setTimeout(() => {
      if (slot.disposed) return;
      const at = this.music && slot === this.current ? roomPosition(this.music.current, serverNow()) ?? 0 : 0;
      slot.grant = null;
      void this.grant(slot, at);
    }, 1000);
  }

  /** Starts the current and next streams afresh (a quality change). */
  private reload() {
    const music = this.music;
    this.drop("current");
    this.drop("next");
    if (music) this.setState(music);
  }

  private tick() {
    const music = this.music;
    const slot = this.current;
    if (!music?.current || !slot || slot.disposed) return;
    const now = serverNow();
    const position = roomPosition(music.current, now);
    // The track is over: the next one starts at its end. The server says so within a quarter
    // second; a preloaded next track starts on time without waiting for that.
    if (position !== null && position >= music.current.entry.durationMs) {
      const upcoming = music.queue[0];
      if (upcoming && this.next?.entry.id === upcoming.id) {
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
      slot.playingSince = null;
      const paused = music.current.pausedAt;
      if (paused != null && slot.grant && slot.audio.readyState > 0 && Math.abs(slot.mediaPosition() - paused) > 300 && paused >= slot.mediaStartMs) {
        slot.audio.currentTime = (paused - slot.mediaStartMs) / 1000;
      }
      this.status();
      return;
    }
    if (!slot.grant) return;
    const target = position - slot.mediaStartMs;
    if (target < 0) {
      this.waitForStart(slot, -target);
      return;
    }
    if (slot.audio.paused) {
      this.startAt(slot, target, "seek");
      return;
    }
    this.follow(slot, target);
    this.checkKeepUp(slot, position);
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
      slot.learning = { kind: "start", at: performance.now() };
      void slot.audio.play().catch((e) => dbg("music", "play() failed", e));
    }, Math.max(0, inMs - this.startLeadMs));
  }

  /** Starts mid-track (a join, a resume, a seek), ahead by what a seek takes here. */
  private startAt(slot: Slot, targetMs: number, kind: "start" | "seek") {
    slot.audio.currentTime = (targetMs + this.seekLeadMs) / 1000;
    slot.audio.playbackRate = 1;
    slot.drifts = [];
    slot.learning = { kind, at: performance.now() };
    void slot.audio.play().catch((e) => dbg("music", "play() failed", e));
  }

  /** Keeps a playing element on the room's timeline. */
  private follow(slot: Slot, targetMs: number) {
    const drift = slot.audio.currentTime * 1000 - targetMs;
    slot.drifts = [...slot.drifts.slice(-2), drift];
    const settled = median(slot.drifts);
    // Learn how late this computer starts, from the first readings after a start or seek.
    if (slot.learning && performance.now() - slot.learning.at > 600 && slot.drifts.length === 3) {
      const lead = slot.learning.kind === "start" ? "startLeadMs" : "seekLeadMs";
      this[lead] = Math.min(600, Math.max(0, this[lead] - settled));
      slot.learning = null;
    }
    const fix = correction(settled, slot.correcting);
    slot.correcting = fix.correcting;
    if (fix.seek) {
      const ahead = slot.bufferedAheadMs();
      const reachable = slot.grant?.quality === "original" || (settled > 0 && settled / 1000 < slot.audio.currentTime) || -settled < ahead;
      if (reachable) this.startAt(slot, targetMs, "seek");
      else this.reload();
      return;
    }
    if (slot.audio.playbackRate !== fix.rate) slot.audio.playbackRate = fix.rate;
  }

  /** A lossless library stream that can't keep up here drops to Opus, for this listener only. */
  private checkKeepUp(slot: Slot, positionMs: number) {
    if (slot.grant?.quality !== "original" || slot.entry.source !== "library" || slot.playingSince === null) return;
    const played = performance.now() - slot.playingSince;
    if (!cantKeepUp(slot.stalls, Date.now(), played, slot.bufferedAheadMs())) return;
    dbg("music", `Lossless can't keep up at ${Math.round(positionMs)} ms: Opus from here`);
    this.prefersOpus = true;
    this.reload();
  }

  private status() {
    const grant = this.current?.grant ?? null;
    const status: PlaybackStatus = {
      quality: grant?.quality ?? null,
      reason: grant?.quality === "opus" ? (grant.reason === "budget" ? "budget" : "connection") : null,
      bitrate: grant?.bitrate ?? null,
      buffering: !!this.current && !this.current.audio.paused && this.current.audio.readyState < 3,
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
      mediaMs: slot.mediaPosition(),
      roomMs: roomPosition(this.music.current, serverNow()),
      rate: slot.audio.playbackRate,
      paused: slot.audio.paused,
    };
  }
}
