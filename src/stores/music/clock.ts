import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";

/**
 * The server's clock as this computer reads it. A room's timeline is in server time, so every
 * listener measures how far their clock is from the server's: a few round trips to the server,
 * keeping the one that took least (its midpoint is the most exact), repeated every minute.
 */
const SAMPLES = 8;
const REMEASURE_MS = 60_000;

let offsetMs = 0;
let measuredAt = 0;
let measuring: Promise<void> | null = null;

/** The server's time now, in ms. */
export function serverNow(): number {
  return Date.now() + offsetMs;
}

/** One sample: the server's time against the midpoint of the round trip. */
export function offsetFromSample(sentAt: number, serverTime: number, roundTripMs: number): number {
  return serverTime - (sentAt + roundTripMs / 2);
}

async function measure() {
  let best: { roundTrip: number; offset: number } | null = null;
  for (let i = 0; i < SAMPLES; i++) {
    const sentAt = Date.now();
    const started = performance.now();
    try {
      const { now } = await api.getMusicClock();
      const roundTrip = performance.now() - started;
      if (!best || roundTrip < best.roundTrip) best = { roundTrip, offset: offsetFromSample(sentAt, now, roundTrip) };
    } catch (e) {
      dbg("music", "Clock sample failed", e);
    }
  }
  if (best) {
    offsetMs = best.offset;
    measuredAt = Date.now();
    dbg("music", `Clock: server ${Math.round(offsetMs)} ms off, round trip ${best.roundTrip.toFixed(1)} ms`);
  }
}

/** Measures the clock unless it was measured within the last minute (`force` measures anyway). */
export function measureClock(force = false): Promise<void> {
  if (!force && measuredAt && Date.now() - measuredAt < REMEASURE_MS) return Promise.resolve();
  measuring ??= measure().finally(() => { measuring = null; });
  return measuring;
}
