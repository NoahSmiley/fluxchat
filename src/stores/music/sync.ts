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

/** Where the room is, for the position bar: the timeline's place, else where it paused, held to the track. */
export function shownPosition(current: MusicCurrent | null, serverTime: number): number {
  if (!current) return 0;
  const position = roomPosition(current, serverTime) ?? current.pausedAt ?? 0;
  return Math.max(0, Math.min(position, current.entry.durationMs));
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

/** One check of a playing element: whether it moved, and whether its data was still coming. */
export interface Check {
  moved: boolean;
  fed: boolean;
}

/**
 * Whether this connection is slower than the music: over at least ten seconds of checks, more than
 * 15% of the time the element stood still while its data kept coming. Standing still with nothing
 * coming is the server or the connection gone, not slow: the player asks for that stream again. A
 * start's or a seek's own moment of buffering is a check or two, and the end of a file loaded to its
 * end plays on.
 */
export function cantKeepUp(checks: Check[], perSecond: number): boolean {
  if (checks.length < 10 * perSecond) return false;
  const starved = checks.filter((c) => !c.moved && c.fed).length;
  return starved / checks.length > 0.15;
}
