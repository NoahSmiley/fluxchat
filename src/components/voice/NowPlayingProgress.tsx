import { useEffect, useState, type CSSProperties } from "react";
import { serverNow } from "@/stores/music/clock.js";
import { roomPosition } from "@/stores/music/sync.js";
import type { MusicCurrent } from "@/types/shared.js";

/** Where the strip's line starts, and how it moves from there. */
interface StripProgress {
  /** How much of the track has played, 0 to 1. */
  from: number;
  /** While it plays: ms the line takes to reach the end. Null while paused: it holds still. */
  runMs: number | null;
  /** ms before it moves: a start the room scheduled a moment ahead. */
  delayMs: number;
}

/** In reduced motion the line moves in steps this far apart instead of gliding. */
const REDUCED_STEP_MS = 5000;

/**
 * The line at `now` (server time): the room's position in the track (sync.ts), the same for
 * everyone in the room. Null while the track is getting ready.
 */
function stripProgress(current: MusicCurrent, now: number): StripProgress | null {
  const { entry, loading } = current;
  if (loading || entry.durationMs <= 0) return null;
  const position = roomPosition(current, now);
  if (position === null) return { from: clamp((current.pausedAt ?? 0) / entry.durationMs), runMs: null, delayMs: 0 };
  const at = Math.min(Math.max(position, 0), entry.durationMs);
  return { from: at / entry.durationMs, runMs: entry.durationMs - at, delayMs: Math.max(0, -position) };
}

function clamp(fraction: number): number {
  return Math.min(Math.max(fraction, 0), 1);
}

/**
 * What's left, in words: whole minutes ("3 min left"), rounded, then "Under a minute left". The
 * line shows the exact place; the words only say how long until the next track, and whole minutes
 * change once a minute, where a seconds count (once a second) would keep the call's view busy.
 */
export function timeLeftText(remainingMs: number): string {
  return remainingMs < 60_000 ? "Under a minute left" : `${Math.round(remainingMs / 60_000)} min left`;
}

/** ms from now until `timeLeftText` changes, with `remainingMs` left; null once it no longer will. */
export function nextChangeMs(remainingMs: number): number | null {
  if (remainingMs < 60_000) return null;
  const minutes = Math.round(remainingMs / 60_000);
  // It changes as the time left falls past the half minute that rounds down to one less.
  const boundary = minutes === 1 ? 60_000 : (minutes - 0.5) * 60_000;
  return remainingMs - boundary + 1;
}

/**
 * The room's place in the track, along the strip's foot: a line from where the room is to the end,
 * as one CSS animation of its scale over the time left, so nothing runs per frame. A seek, a pause,
 * a resume or another track mounts it anew (`progressKey`); paused, it holds still.
 */
export function ProgressLine({ current }: { current: MusicCurrent }) {
  // Measured once, as it mounts: the animation carries it from there.
  const [progress] = useState(() => stripProgress(current, serverNow()));
  if (!progress) return null;
  const running = progress.runMs !== null;
  const style = {
    transform: `scaleX(${progress.from})`,
    ...(running && {
      animationDuration: `${progress.runMs}ms`,
      animationDelay: `${progress.delayMs}ms`,
      "--steps": Math.max(1, Math.round(progress.runMs! / REDUCED_STEP_MS)),
    }),
  } as CSSProperties;
  return (
    <span className="call-strip-progress" aria-hidden="true">
      <span className="call-strip-progress-fill ui-motion" data-running={running || undefined} style={style} />
    </span>
  );
}

/** What the line depends on: it starts over when any of it changes. */
export function progressKey(current: MusicCurrent): string {
  const { entry, startedAt, pausedAt, loading } = current;
  return `${entry.id}:${entry.durationMs}:${startedAt}:${pausedAt}:${loading}`;
}

/**
 * "3 min left", "Under a minute left", or "Paused", quietly beside the credits. It is set again only
 * when its words change, on a timer for that moment: at most once a minute.
 */
export function TimeLeft({ current }: { current: MusicCurrent }) {
  const [, setChanged] = useState(0);
  const { entry, loading } = current;
  const position = roomPosition(current, serverNow());
  useEffect(() => {
    const now = roomPosition(current, serverNow());
    if (now === null) return;
    const wait = nextChangeMs(entry.durationMs - Math.min(Math.max(now, 0), entry.durationMs));
    if (wait === null) return;
    // A start scheduled ahead: the clock starts counting once it plays.
    const timer = setTimeout(() => setChanged((n) => n + 1), wait + Math.max(0, -now));
    return () => clearTimeout(timer);
  });
  if (loading) return null;
  const text = position === null
    ? "Paused"
    : timeLeftText(entry.durationMs - Math.min(Math.max(position, 0), entry.durationMs));
  return <span className="call-strip-left">{text}</span>;
}
