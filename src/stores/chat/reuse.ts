import type { Message } from "@/types/shared.js";
import type { ReactionsByMessage } from "./types.js";

/**
 * Keeping what's already shown when a refetch brings the same data back. Views are restored from
 * snapshots and then refreshed from the server (snapshots.ts); handing React the very same objects
 * for what didn't change means rows memoized on them (ChannelMessage, the sidebar) stay put instead
 * of rendering again with identical content.
 */

/** Deep equality for JSON-shaped values (what the API returns), whatever the key order. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => sameJson(item, b[i]));
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** `next`, or `prev` itself when they hold the same data. */
export function reuseIfSame<T>(next: T, prev: T): T {
  return sameJson(next, prev) ? prev : next;
}

/** `next`, with `prev`'s object for each message that hasn't changed (and `prev` itself if none did). */
export function reuseMessages(next: Message[], prev: Message[]): Message[] {
  if (prev.length === 0) return next;
  const shown = new Map(prev.map((m) => [m.id, m]));
  let unchanged = next.length === prev.length;
  const out = next.map((m, i) => {
    const old = shown.get(m.id);
    const kept = old !== undefined && sameJson(old, m) ? old : m;
    if (kept !== prev[i]) unchanged = false;
    return kept;
  });
  return unchanged ? prev : out;
}

/** `next`, with `prev`'s reaction list for each message whose reactions haven't changed. */
export function reuseReactions(next: ReactionsByMessage, prev: ReactionsByMessage): ReactionsByMessage {
  const ids = Object.keys(next);
  let unchanged = ids.length === Object.keys(prev).length;
  const out: ReactionsByMessage = {};
  for (const id of ids) {
    const old = prev[id];
    out[id] = old !== undefined && sameJson(old, next[id]) ? old : next[id];
    if (out[id] !== old) unchanged = false;
  }
  return unchanged ? prev : out;
}
