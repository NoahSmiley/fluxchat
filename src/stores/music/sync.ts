import type { MusicCurrent } from "@/types/shared.js";

/**
 * How a listener's player follows the room's timeline. Positions are in ms of the track; the
 * server's `startedAt` is when position 0 plays. A player more than SEEK_MS off jumps; between
 * NUDGE_MS and that it plays up to 3% faster or slower (pitch kept) until it is back within
 * SETTLED_MS. Listeners hear each other's voices 135-200 ms late and never each other's music,
 * so tens of milliseconds between players can't be heard.
 */
const SEEK_MS = 300;
const NUDGE_MS = 20;
const SETTLED_MS = 8;
const MAX_RATE_CHANGE = 0.03;

/** Where the room is in the current track at `serverTime`, or null while paused or loading. */
export function roomPosition(current: MusicCurrent | null, serverTime: number): number | null {
  if (!current || current.loading || current.startedAt == null) return null;
  return serverTime - current.startedAt;
}

export interface Correction {
  /** Jump to the room's position. */
  seek: boolean;
  /** The playback rate to play at until the next check. */
  rate: number;
  /** Still closing a gap: keep correcting down to SETTLED_MS. */
  correcting: boolean;
}

/**
 * What to do about a player `driftMs` ahead of the room (negative: behind). The rate moves the
 * gap by a thousandth of itself per ms, so it closes in about a second once small, at most 3%
 * (a 300 ms gap takes ten seconds).
 */
export function correction(driftMs: number, correcting: boolean): Correction {
  const gap = Math.abs(driftMs);
  if (gap > SEEK_MS) return { seek: true, rate: 1, correcting: true };
  if (gap > NUDGE_MS || (correcting && gap > SETTLED_MS)) {
    const change = Math.min(gap / 1000, MAX_RATE_CHANGE);
    return { seek: false, rate: driftMs > 0 ? 1 - change : 1 + change, correcting: true };
  }
  return { seek: false, rate: 1, correcting: false };
}

/** The middle of the last few drift readings, so one late timer doesn't move the player. */
export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Whether a lossless stream can't keep up on this connection: two stalls within a minute, or
 * under three seconds buffered once ten seconds have played.
 */
export function cantKeepUp(stallTimes: number[], now: number, playedMs: number, bufferedAheadMs: number): boolean {
  const recent = stallTimes.filter((t) => now - t < 60_000).length;
  return recent >= 2 || (playedMs > 10_000 && bufferedAheadMs < 3_000);
}
