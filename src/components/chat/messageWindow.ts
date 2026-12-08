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

// ── Looking again as messages arrive ──
//
// A long history and a new message: the items before it are the same as at the last look, so
// only the new ones (and those still waiting to be measured) are looked at, and the slots summed
// before them stand. What a new message costs then doesn't grow with the history above it.

/** Which items need measuring, and where each one is. */
export interface Checked {
  keyIndex: Map<string, number>;
  /** Ascending. */
  unmeasured: number[];
  /** The first item this look found new: 0 when it looked at them all. */
  from: number;
  /** The look this one built on: its items are the first `from` of this one's. */
  base: Checked | null;
}

/** A look, with what it was taken over. */
export interface Look<T extends { key: string }> {
  items: readonly T[];
  count: number;
  /** What the items' heights depend on besides the items, compared one by one. */
  deps: readonly unknown[];
  checked: Checked;
}

/**
 * Looks over `items`: their places by key, and which are `waiting` to be measured. Builds on `last`
 * when the items only grew at the end (the first ones the very same objects) and `deps` are the
 * same: the last look's places stand (its map takes the new keys), and of its items only the ones
 * still waiting are asked about again.
 */
export function lookAt<T extends { key: string }>(
  last: Look<T> | null,
  items: readonly T[],
  deps: readonly unknown[],
  waiting: (index: number) => boolean,
): Look<T> {
  const grew = !!last && last.count <= items.length && last.deps.length === deps.length
    && last.deps.every((dep, i) => dep === deps[i]) && sameStart(last.items, last.count, items);
  const from = grew ? last.count : 0;
  const keyIndex = grew ? last.checked.keyIndex : new Map<string, number>();
  const unmeasured = grew ? last.checked.unmeasured.filter(waiting) : [];
  for (let i = from; i < items.length; i++) {
    keyIndex.set(items[i].key, i);
    if (waiting(i)) unmeasured.push(i);
  }
  return { items, count: items.length, deps, checked: { keyIndex, unmeasured, from, base: grew ? last.checked : null } };
}

/** Every item's slot, and their sums, for one look. */
export interface Sums {
  n: number;
  slots: Float64Array;
  prefix: Float64Array;
  /** 1 where the slot is the estimate: the item isn't measured. */
  estimated: Uint8Array;
  /** Of the measured slots before each item: their sum, and how many there are. */
  measuredPrefix: Float64Array;
  measuredCount: Uint32Array;
  /** What an item not measured takes: the average of the measured ones. */
  estimate: number;
  checked: Checked;
}

/**
 * The items' slots and their sums: each measured item's own (`slotOf`), the average of those for
 * the rest. Built on `last` when its look is this one or the one this built on: the slots before
 * `changedFrom` (the first item measured again since) and before the new items stand, and only
 * those are asked for. Should the average move with estimates among them, their sums are added up
 * again from the slots kept, without asking.
 */
export function sumSlots(last: Sums | null, checked: Checked, n: number, changedFrom: number, slotOf: (index: number) => number | undefined): Sums {
  const same = !!last && (checked === last.checked || checked.base === last.checked);
  const from = last && same ? Math.min(changedFrom, checked === last.checked ? n : checked.from, last.n, n) : 0;
  if (last && same && from === n && last.n === n) return { ...last, checked };
  const slots = new Float64Array(n);
  const estimated = new Uint8Array(n);
  const measuredPrefix = new Float64Array(n + 1);
  const measuredCount = new Uint32Array(n + 1);
  if (last && from > 0) {
    slots.set(last.slots.subarray(0, from));
    estimated.set(last.estimated.subarray(0, from));
    measuredPrefix.set(last.measuredPrefix.subarray(0, from + 1));
    measuredCount.set(last.measuredCount.subarray(0, from + 1));
  }
  for (let i = from; i < n; i++) {
    const slot = slotOf(i);
    slots[i] = slot ?? 0;
    estimated[i] = slot === undefined ? 1 : 0;
    measuredPrefix[i + 1] = measuredPrefix[i] + (slot ?? 0);
    measuredCount[i + 1] = measuredCount[i] + (slot === undefined ? 0 : 1);
  }
  const estimate = measuredCount[n] > 0 ? measuredPrefix[n] / measuredCount[n] : 48;
  const prefix = new Float64Array(n + 1);
  // The sums before `from` stand, unless the average moved and some of those slots are it.
  const kept = last && from > 0 && (estimate === last.estimate || last.measuredCount[from] === from) ? from : 0;
  if (last && kept > 0) prefix.set(last.prefix.subarray(0, kept + 1));
  for (let i = kept; i < n; i++) {
    if (estimated[i]) slots[i] = estimate;
    prefix[i + 1] = prefix[i] + slots[i];
  }
  return { n, slots, prefix, estimated, measuredPrefix, measuredCount, estimate, checked };
}

/** Whether `longer` starts with the very items of the first `count` of `shorter`. */
function sameStart(shorter: readonly object[], count: number, longer: readonly object[]): boolean {
  for (let i = count - 1; i >= 0; i--) if (shorter[i] !== longer[i]) return false;
  return true;
}
