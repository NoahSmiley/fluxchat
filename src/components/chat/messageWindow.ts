/**
 * The arithmetic of a windowed message list (useMessageWindow): which rows to mount, and the
 * spacers that stand in for the rest. A spacer is exactly as tall as the rows it replaces, so a
 * mounted row sits where it would with every row mounted, to the pixel.
 *
 * Each item's slot is its height plus the gap above it (its margin, collapsed with the margin of
 * the item before). Only messages have no bottom margin, so a run of mounted items always starts
 * right after a message (or at the first item) and ends on a message: then the margins around a
 * spacer add up exactly as they would around the rows it replaces.
 */

/** Rendered in order: a spacer standing in for unmounted items, or the item at `index`. */
export type WindowEntry = { space: number; key: string } | { index: number };

/** prefix[i] = the slots of items 0..i-1 added up; prefix[n] is the height of them all. */
export function prefixSums(slots: ArrayLike<number>): Float64Array {
  const prefix = new Float64Array(slots.length + 1);
  for (let i = 0; i < slots.length; i++) prefix[i + 1] = prefix[i] + slots[i];
  return prefix;
}

/** The first item whose slot ends below `y` (n if none): the item at height `y`. */
export function itemAt(prefix: Float64Array, y: number): number {
  let lo = 0;
  let hi = prefix.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prefix[mid + 1] > y) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Items `[start, end)` covering `[top, bottom)` of the item area. */
export function rangeFor(prefix: Float64Array, top: number, bottom: number): [number, number] {
  const n = prefix.length - 1;
  const start = Math.min(itemAt(prefix, top), n);
  let end = Math.max(start, itemAt(prefix, bottom));
  if (end < n && prefix[end] < bottom) end++;
  return [start, end];
}

/**
 * Widens `[start, end)` so it starts after a message and ends on one: dividers have a bottom
 * margin that would not collapse the same way into a spacer.
 */
export function alignRange(start: number, end: number, n: number, isDivider: (i: number) => boolean): [number, number] {
  let s = Math.max(0, Math.min(start, n));
  let e = Math.max(s, Math.min(end, n));
  while (s > 0 && isDivider(s - 1)) s--;
  while (e < n && e > s && isDivider(e - 1)) e++;
  return [s, e];
}

/**
 * What to render for the ranges of items to mount: the items in order, with a spacer for every
 * run left out. The spacers' keys follow the item after them, so mounted rows keep their places.
 */
export function planWindow(
  ranges: ReadonlyArray<readonly [number, number]>,
  prefix: Float64Array,
  isDivider: (i: number) => boolean,
  keyOf: (i: number) => string,
): WindowEntry[] {
  const n = prefix.length - 1;
  const aligned = ranges
    .map(([s, e]) => alignRange(s, e, n, isDivider))
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of aligned) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  const out: WindowEntry[] = [];
  let at = 0;
  for (const [s, e] of merged) {
    if (s > at) out.push({ space: prefix[s] - prefix[at], key: at === 0 ? "space-top" : `space-${keyOf(s)}` });
    for (let i = s; i < e; i++) out.push({ index: i });
    at = e;
  }
  if (at < n) out.push({ space: prefix[n] - prefix[at], key: at === 0 ? "space-top" : "space-end" });
  return out;
}
