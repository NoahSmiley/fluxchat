/**
 * What a stream is asked to be and what its viewers get of it, said in the screen room
 * (docs/STREAMING.md, "Readouts"), so each side's readout shows the other's measurements and
 * never passes a target off as one.
 *
 *  - `flux.stream` (the streamer's window): the preset's size and frame rate, "1920x1080@60".
 *    Viewers show it as the target beside what they measure.
 *  - `flux.received` (each viewer, the window or its pop-out): what it shows of the stream it
 *    watches, over the last seconds, "57,1920,1080,3,0" (frames shown a second, the decoded size,
 *    packets lost per thousand, freezes since it started watching). The streamer's details list
 *    it for each viewer: what the stream is "really" at, where it is watched.
 */
import { memberOf } from "./stream-identity.js";
import { parseWatching, WATCHING_ATTRIBUTE } from "./watching.js";

export const TARGET_ATTRIBUTE = "flux.stream";
export const RECEIVED_ATTRIBUTE = "flux.received";

export interface StreamTarget {
  width: number;
  height: number;
  fps: number;
}

export function formatTarget(t: StreamTarget): string {
  return `${Math.round(t.width)}x${Math.round(t.height)}@${Math.round(t.fps)}`;
}

export function parseTarget(value: string | undefined): StreamTarget | null {
  const m = /^(\d+)x(\d+)@(\d+)$/.exec(value ?? "");
  if (!m) return null;
  const [width, height, fps] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return width > 0 && height > 0 && fps > 0 ? { width, height, fps } : null;
}

export interface Received {
  /** Frames shown a second. */
  fps: number;
  /** The size decoded. */
  width: number;
  height: number;
  /** Share of packets lost over the last seconds, 0..100. */
  lossPercent: number;
  freezes: number;
}

export function formatReceived(r: Received): string {
  return [
    Math.round(r.fps), Math.round(r.width), Math.round(r.height),
    Math.round(Math.min(Math.max(r.lossPercent, 0), 100) * 10), Math.max(0, Math.round(r.freezes)),
  ].join(",");
}

export function parseReceived(value: string | undefined): Received | null {
  const parts = (value ?? "").split(",").map(Number);
  if (parts.length !== 5 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const [fps, width, height, permille, freezes] = parts;
  if (width === 0 || height === 0) return null;
  return { fps, width, height, lossPercent: permille / 10, freezes };
}

interface Member {
  identity: string;
  attributes?: Record<string, string>;
}

/**
 * What each member watching `self`'s stream says it receives, by member: from their window, or
 * from their pop-out (`<userId>-viewer`) while the stream is in it. Who watches is what their
 * window says (`flux.watching`).
 */
export function viewersReceived(remotes: Iterable<Member>, self: string): Map<string, Received> {
  const all = [...remotes];
  const watchers = new Set(all
    .filter((p) => parseWatching(p.attributes?.[WATCHING_ATTRIBUTE]).has(self))
    .map((p) => memberOf(p.identity)));
  const out = new Map<string, Received>();
  for (const p of all) {
    const member = memberOf(p.identity);
    if (member === self || !watchers.has(member)) continue;
    const received = parseReceived(p.attributes?.[RECEIVED_ATTRIBUTE]);
    if (received) out.set(member, received);
  }
  return out;
}
