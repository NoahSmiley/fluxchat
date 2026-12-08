import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { itemAt, lookAt, planWindow, rangeFor, sumSlots, type Look, type Sums, type WindowEntry } from "./messageWindow.js";

/** Within this many px of the bottom counts as at the bottom. */
const PIN_SLOP = 4;
/** Rows are mounted this far past the viewport, above and below: further than the browsers load lazy images ahead. */
const OVERSCAN = 3000;
/** The window moves once fewer than this many px of mounted rows are left past the viewport. */
const MIN_MARGIN = 1500;
/** Rows kept mounted at the bottom while you read further up, so jumping back finds them drawn. */
const BOTTOM_KEEP = 1500;
/** At most this many items are mounted at once only to be measured. */
const MEASURE_CAP = 200;
/** Items mounted only to be measured leave the DOM this long after they were. */
const TRIM_DELAY_MS = 250;

export interface WindowItem {
  key: string;
  kind: string;
  /** A message item's message: its measurement lives as long as it does. */
  message?: object;
}

interface Measure {
  /** The margin above it, collapsed with the one below the item before. */
  gap: number;
  /** Its border box. */
  height: number;
  /** What it was measured after, and with (sigOf): if either changes, it is measured again. */
  prev: string;
  sig: readonly unknown[];
}

/**
 * The heights of the items measured so far, kept for the session, so going back to a long
 * conversation mounts only what is in view: by message object (the stores keep a message's object
 * until it changes, and when they drop it, its measurement goes with it), and dividers by their
 * key and the item before them (the same day divides many conversations).
 */
const messageMeasures = new WeakMap<object, Measure>();
const dividerMeasures = new Map<string, Measure>();
const MAX_DIVIDER_MEASURES = 5_000;
const measureOf = (item: WindowItem, prev: string) => (item.message ? messageMeasures.get(item.message) : dividerMeasures.get(`${item.key} ${prev}`));
function remember(item: WindowItem, measure: Measure) {
  if (item.message) {
    messageMeasures.set(item.message, measure);
    return;
  }
  if (dividerMeasures.size >= MAX_DIVIDER_MEASURES) {
    dividerMeasures.clear();
    dividerEpoch++;
  }
  dividerMeasures.set(`${item.key} ${measure.prev}`, measure);
}
/** Bumped whenever a measurement changes, so slots are summed again. */
let measuresVersion = 0;
/** Bumped when the dividers' measurements are let go: every item gets a fresh look then. */
let dividerEpoch = 0;

function sameSig(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Holds `row` at `height` until its images that haven't loaded yet have (or failed); false if it
 * has none, and the difference is something else.
 */
function holdForImages(row: HTMLElement, height: number): boolean {
  const pending = [...row.querySelectorAll("img")].filter((img) => !img.complete);
  if (pending.length === 0) return false;
  row.style.minHeight = `${height}px`;
  let left = pending.length;
  const done = () => {
    if (--left === 0) row.style.minHeight = "";
  };
  for (const img of pending) {
    img.addEventListener("load", done, { once: true });
    img.addEventListener("error", done, { once: true });
  }
  return true;
}

function messageKey(items: readonly WindowItem[], fromEnd: boolean): string | undefined {
  for (let k = 0; k < items.length; k++) {
    const item = items[fromEnd ? items.length - 1 - k : k];
    if (item.kind === "message") return item.key;
  }
  return undefined;
}

interface Win {
  /** Pinned to the newest: the last screens of items, and whatever arrives. Or a range of items. */
  bottom: boolean;
  startKey: string;
  /** Null: to the end. */
  endKey: string | null;
  /** Rows the DOM needs to keep when the window moved: focused, playing media, a selection's ends. */
  held: string[];
  heldRange: [string, string] | null;
  version: number;
}

const BOTTOM: Win = { bottom: true, startKey: "", endKey: null, held: [], heldRange: null, version: 0 };

export interface MessageWindow {
  /** At the newest message (new ones keep it there). */
  atBottom: boolean;
  /** More than a screen above the bottom: worth offering a jump back. */
  far: boolean;
  scrollToBottom: (smooth?: boolean) => void;
  /** Call from the scroller's onScroll. */
  onScroll: () => void;
  /** What to render, in order: spacers (`{ space, key }`) and items (`{ index }`). */
  entries: WindowEntry[];
  /** The item was mounted earlier in this conversation and has been out of the window since. */
  isRemount: (key: string) => boolean;
  /** Mounts message `key` if it isn't, then hands its row to `then` (to bring it into view, focus it). */
  reveal: (key: string, then: (row: HTMLElement) => void) => void;
  /** The item's top in the scroller's content, mounted or not; null if it isn't in the list. */
  itemTop: (key: string) => number | null;
}

/**
 * A bottom-anchored message list that mounts only the rows near the viewport. It opens at the
 * newest message (again whenever `resetKey` changes), stays pinned to the bottom while messages
 * arrive or images load if it was there, and holds the reading position when older messages
 * load above. Native scroll anchoring is off (overflow-anchor: none in CSS) so the browsers
 * behave alike.
 *
 * Only the reader scrolling up unpins it. Content growing under a pinned list (an image decoding
 * a frame after the scroll that followed the last one) never does.
 *
 * Every item is mounted when it first shows up (or when what its height depends on changes) and
 * measured; from then on the window decides. Spacers stand in for the rows outside it at their
 * measured heights, so the list lays out to the pixel as it would with every row mounted, and
 * the scrollbar is the same. Some rows stay mounted out of view: `keep` (being edited, an open
 * menu, the keyboard's focus target), the focused one, ones playing media, a text selection's,
 * and the newest screen or so.
 */
export function useMessageWindow({ scrollRef, contentRef, items, sigOf, sigDeps, resetKey, enabled, keep, above = "" }: {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  /** Oldest first. */
  items: readonly WindowItem[];
  /** What an item's height depends on besides the item before it, compared entry by entry. */
  sigOf: (index: number) => readonly unknown[];
  /** When sigOf's answers may have changed. */
  sigDeps: readonly unknown[];
  resetKey: string;
  /** Off: every item is mounted (search results, which are few). */
  enabled: boolean;
  keep: readonly (string | null | undefined)[];
  /**
   * What is drawn above the items (the channel's start, a loading row), as a key: when it changes,
   * the view holds in that same commit, before anything is drawn. (Without it, a change there is
   * caught when the content's size changes, also before it is drawn.)
   */
  above?: string;
}): MessageWindow {
  const pinned = useRef(true);
  const lastTop = useRef(0);
  const [state, setState] = useState({ atBottom: true, far: false });
  const firstKey = enabled ? messageKey(items, false) : undefined;
  const lastKey = enabled ? messageKey(items, true) : undefined;
  const snapshot = useRef({ resetKey, firstKey, lastKey, above, height: 0, top: 0 });

  const [win, setWin] = useState<Win>(BOTTOM);
  const [winFor, setWinFor] = useState(resetKey);
  if (winFor !== resetKey) {
    setWinFor(resetKey);
    setWin((w) => ({ ...BOTTOM, version: w.version + 1 }));
  }
  const viewHeight = useRef(800);
  /** The scroller's y where the first item's slot begins (below the channel's start, the spinner). */
  const origin = useRef(0);
  const mountedNow = useRef(new Set<string>());
  const mountedOnce = useRef({ resetKey, keys: new Set<string>() });
  /**
   * Rows mounted again at another height than they had (an image the browser must load again):
   * their slot then, which they are expected to return to. Until they do, their changes are the
   * window's doing, and the view is held against them.
   */
  const settling = useRef(new Map<string, number>());
  const pendingReveal = useRef<{ key: string; then: (row: HTMLElement) => void } | null>(null);
  const settleAfterEntrance = useRef(false);

  // ── The model: which items need measuring, and every item's slot summed ──

  // Items measured since the last look stay mounted until the next one (the trim, shortly after),
  // so a commit never mounts rows only to unmount them before they are drawn.
  const [trims, setTrims] = useState(0);
  /**
   * The last look and sums, to build on (messageWindow.ts lookAt, sumSlots): messages arriving
   * only add items at the end, and then only the new ones are looked at and summed, not the whole
   * history again. `changedFrom` is the first item measured again since the last sums.
   */
  const lastLook = useRef<Look<WindowItem> | null>(null);
  const lastSums = useRef<Sums | null>(null);
  const changedFrom = useRef(Infinity);
  const checked = useMemo(() => {
    // Not trims: a trim's look has the same items, and of them asks only about the ones that were
    // waiting (a measured item stays so while the items and these stay the same).
    const deps = [enabled, dividerEpoch, ...sigDeps.filter((dep) => dep !== items)];
    const look = lookAt(lastLook.current, items, deps, (i) => {
      if (!enabled) return false;
      const prev = i > 0 ? items[i - 1].key : "";
      const m = measureOf(items[i], prev);
      return !m || m.prev !== prev || !sameSig(m.sig, sigOf(i));
    });
    lastLook.current = look;
    return look.checked;
    // sigOf is read through sigDeps; trims asks for another look.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, enabled, trims, ...sigDeps]);

  const version = measuresVersion;
  const model = useMemo(() => {
    const sums = sumSlots(lastSums.current, checked, items.length, changedFrom.current, (i) => {
      const m = enabled ? measureOf(items[i], i > 0 ? items[i - 1].key : "") : undefined;
      return m ? m.gap + m.height : undefined;
    });
    lastSums.current = sums;
    changedFrom.current = Infinity;
    return { ...sums, keyIndex: checked.keyIndex, unmeasured: checked.unmeasured };
    // items arrive through checked; the versions mark new measurements.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checked, version, win.version]);
  const modelRef = useRef(model);
  modelRef.current = model;
  const itemsRef = useRef(items);
  itemsRef.current = items;

  // ── What to mount ──

  const { n, prefix } = model;
  const view = viewHeight.current;
  const fromBottom = (px: number) => itemAt(prefix, prefix[n] - view - px);
  let windowRange: [number, number] = [0, n];
  const ranges: [number, number][] = [];
  if (enabled) {
    const start = win.bottom ? undefined : model.keyIndex.get(win.startKey);
    const end = win.bottom || win.endKey === null ? n : model.keyIndex.get(win.endKey);
    windowRange = start === undefined || end === undefined ? [fromBottom(OVERSCAN), n] : [start, end === n ? n : end + 1];
    ranges.push(windowRange);
    if (windowRange[1] < n) ranges.push([fromBottom(BOTTOM_KEEP), n]);
    const hold = (key: string | null | undefined) => {
      const i = key == null ? undefined : model.keyIndex.get(key);
      if (i !== undefined) ranges.push([i, i + 1]);
    };
    keep.forEach(hold);
    hold(pendingReveal.current?.key);
    win.held.forEach(hold);
    if (win.heldRange) {
      const a = model.keyIndex.get(win.heldRange[0]);
      const b = model.keyIndex.get(win.heldRange[1]);
      if (a !== undefined && b !== undefined) ranges.push([Math.min(a, b), Math.max(a, b) + 1]);
    }
    for (const i of model.unmeasured.slice(-MEASURE_CAP)) ranges.push([i, i + 1]);
  }
  const rangesKey = ranges.map(([s, e]) => `${s}:${e}`).join(",");
  const entries = useMemo<WindowEntry[]>(
    () => (enabled
      ? planWindow(ranges, prefix, (i) => items[i].kind !== "message", (i) => items[i].key)
      : items.map((_, index) => ({ index }))),
    // The ranges are summed up in rangesKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enabled, items, prefix, rangesKey],
  );
  const windowRef = useRef(windowRange);
  windowRef.current = windowRange;
  const winRef = useRef(win);
  winRef.current = win;

  // ── Scroll state ──

  /**
   * What the reader is looking at while the list isn't pinned: the first message row whose bottom
   * is below the view's top, and how far below the view's top its top was at the last look. Content
   * changing above it (a loading row, an older page, reactions, an image of unknown size loading,
   * a row mounted again at another height) moves it; `hold` scrolls by as much, so it stays put.
   */
  const anchor = useRef<{ key: string; offset: number } | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const report = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    snapshot.current.height = el.scrollHeight;
    snapshot.current.top = el.scrollTop;
    lastTop.current = el.scrollTop;
    anchor.current = null;
    const rows = !pinned.current && enabledRef.current ? contentRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") : undefined;
    if (rows?.length) {
      // The rows are in order: the first one reaching below the view's top, by halving.
      const viewTop = el.getBoundingClientRect().top;
      let lo = 0;
      let hi = rows.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rows[mid].getBoundingClientRect().bottom > viewTop) hi = mid;
        else lo = mid + 1;
      }
      const row = rows[lo];
      anchor.current = { key: row.dataset.messageId!, offset: row.getBoundingClientRect().top - viewTop };
    }
    const next = { atBottom: pinned.current || distance <= PIN_SLOP, far: !pinned.current && distance > el.clientHeight };
    setState((s) => (s.atBottom === next.atBottom && s.far === next.far ? s : next));
  }, [scrollRef, contentRef]);

  /**
   * Keeps the row the reader was looking at where it was on screen, after content above it changed
   * since the last look. Not after a scroll since then (the reader's, or a jump): that position
   * stands. Returns whether it found the row.
   */
  const hold = useCallback((): boolean => {
    const el = scrollRef.current;
    const held = anchor.current;
    if (!el || !held || pinned.current || Math.abs(el.scrollTop - lastTop.current) > 1) return false;
    const row = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(held.key)}"]`);
    if (!row) return false;
    const moved = row.getBoundingClientRect().top - el.getBoundingClientRect().top - held.offset;
    if (Math.abs(moved) >= 0.5) el.scrollTop += moved;
    return true;
  }, [scrollRef]);

  const stick = useCallback(() => {
    const el = scrollRef.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [scrollRef]);

  /**
   * Moved up since we last looked (the reader, or a scrollIntoView): unpin. Back at the bottom, or
   * at least where the last look found the bottom while content grew under it (a message arriving
   * between a jump to the bottom and that scroll's event): pin.
   */
  const notice = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atOldBottom = snapshot.current.height - el.scrollTop - el.clientHeight <= PIN_SLOP;
    if (el.scrollTop < lastTop.current - 1) pinned.current = distance <= PIN_SLOP;
    else if (distance <= PIN_SLOP || atOldBottom) pinned.current = true;
  }, [scrollRef]);

  /** Rows that must not leave the DOM now: the focused one, ones playing media, a selection's ends. */
  const heldByDom = useCallback((): Pick<Win, "held" | "heldRange"> => {
    const el = scrollRef.current;
    const held: string[] = [];
    if (!el) return { held, heldRange: null };
    const keyAt = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)
      ?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
    const focused = document.activeElement;
    if (focused && el.contains(focused)) {
      const key = keyAt(focused);
      if (key) held.push(key);
    }
    for (const media of el.querySelectorAll<HTMLElement>("iframe, video, audio")) {
      if (media instanceof HTMLMediaElement && media.paused) continue;
      const key = keyAt(media);
      if (key) held.push(key);
    }
    let heldRange: [string, string] | null = null;
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed) {
      const a = selection.anchorNode && el.contains(selection.anchorNode) ? keyAt(selection.anchorNode) : undefined;
      const b = selection.focusNode && el.contains(selection.focusNode) ? keyAt(selection.focusNode) : undefined;
      if (a && b) heldRange = [a, b];
      else if (a || b) held.push((a ?? b)!);
    }
    return { held, heldRange };
  }, [scrollRef]);

  /**
   * Moves the window when fewer than MIN_MARGIN px of mounted rows are left past the viewport, or
   * more than OVERSCAN + MIN_MARGIN px are (messages arriving at the bottom of a pinned list).
   * `recenter` (the trim) sets it around the viewport whatever the margins.
   */
  const follow = (sync: boolean, recenter = false) => {
    const el = scrollRef.current;
    if (!el || !enabled) return;
    viewHeight.current = el.clientHeight;
    const { n: count, prefix: sums } = modelRef.current;
    if (count === 0) return;
    const top = el.scrollTop - origin.current;
    const bottom = top + el.clientHeight;
    const [start, end] = windowRef.current;
    const short = (start > 0 && top - MIN_MARGIN < sums[start]) || (end < count && bottom + MIN_MARGIN > sums[end]);
    const excess = top - sums[start] > OVERSCAN + MIN_MARGIN || sums[end] - bottom > OVERSCAN + MIN_MARGIN;
    // Opened, the window is counted from the bottom; it follows keys once the reader scrolls
    // away or the first trim comes.
    const bottomMode = winRef.current.bottom;
    if (!recenter && (bottomMode ? pinned.current : !short && !excess)) return;
    const [s, e] = rangeFor(sums, top - OVERSCAN, bottom + OVERSCAN);
    if (e <= s) return;
    const list = itemsRef.current;
    const next = () => setWin((w) => ({
      bottom: false,
      startKey: list[s].key,
      endKey: e >= count ? null : list[e - 1].key,
      ...heldByDom(),
      version: w.version + 1,
    }));
    // Part of the view itself has no rows: mount them before this frame is drawn.
    if (sync && ((start > 0 && top < sums[start]) || (end < count && bottom > sums[end]))) flushSync(next);
    else next();
  };

  // ── Measuring ──

  /**
   * Reads the mounted items' slots from the DOM. Returns how much rows above the view grew when
   * they mounted again (which only windowing causes): the caller scrolls by it, so nothing moves.
   */
  const measure = (plan: WindowEntry[]): number => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content || !enabled) return 0;
    const kids = content.children;
    const first = kids.length - plan.length;
    if (first < 0) return 0;
    const box = el.getBoundingClientRect();
    const scrollTop = el.scrollTop;
    const y = (v: number) => v - box.top + scrollTop;
    let prevBottom = y(first > 0 ? kids[first - 1].getBoundingClientRect().bottom : content.getBoundingClientRect().top);
    origin.current = prevBottom;
    const list = itemsRef.current;
    const before = mountedNow.current;
    const now = new Set<string>();
    if (mountedOnce.current.resetKey !== resetKey) mountedOnce.current = { resetKey, keys: new Set() };
    const once = mountedOnce.current.keys;
    let grew = 0;
    let changed = false;
    for (let j = 0; j < plan.length; j++) {
      const node = kids[first + j] as HTMLElement;
      const rect = node.getBoundingClientRect();
      const entry = plan[j];
      if ("space" in entry) {
        prevBottom = y(rect.bottom);
        continue;
      }
      const i = entry.index;
      const item = list[i];
      if (!item || (item.kind === "message" && node.dataset.messageId !== item.key)) return 0;
      const top = y(rect.top);
      const gap = top - prevBottom;
      let height = rect.height;
      prevBottom = top + height;
      now.add(item.key);
      once.add(item.key);
      // An arrival's entrance (data-fresh) moves its row while it plays: measure it when it ends.
      if (node.dataset.fresh !== undefined && (node.getAnimations?.().length ?? 0) > 0) {
        settleAfterEntrance.current = true;
        continue;
      }
      const prev = i > 0 ? list[i - 1].key : "";
      const sig = sigOf(i);
      const old = measureOf(item, prev);
      const same = !!old && old.prev === prev && sameSig(old.sig, sig);
      // Mounted again without an image it had (the browser dropped it from memory and must load
      // it again, or waits until it is near the view): the row keeps its height meanwhile, as it
      // would have had it stayed mounted.
      if (same && !before.has(item.key) && height < old.height - 0.01 && holdForImages(node, old.height)) {
        height = node.getBoundingClientRect().height;
        prevBottom = top + height;
        // Should it come out at another height once they load (another width since), the view holds.
        settling.current.set(item.key, old.gap + old.height);
      }
      const slot = gap + height;
      const target = settling.current.get(item.key);
      // Back at its height, and not only held there: settled.
      if (same && target !== undefined && !node.style.minHeight && Math.abs(slot - target) < 0.01) settling.current.delete(item.key);
      if (same && old.gap === gap && old.height === height) continue;
      // Mounted again with nothing about it changed, at another height (an image the browser
      // has to load again, a measurement from another width or font), or still on its way back:
      // rows above the view must not move what is in it.
      const remounted = !before.has(item.key);
      if (same && (remounted || target !== undefined)) {
        if (top + height <= scrollTop + 1) grew += slot - (old.gap + old.height);
        if (remounted && target === undefined) settling.current.set(item.key, old.gap + old.height);
      }
      remember(item, { gap, height, prev, sig });
      changedFrom.current = Math.min(changedFrom.current, i);
      changed = true;
    }
    for (const key of settling.current.keys()) if (!now.has(key)) settling.current.delete(key);
    mountedNow.current = now;
    if (changed) measuresVersion++;
    return grew;
  };

  const latest = useRef({ measure, follow });
  latest.current = { measure, follow };

  // After a commit that changed what is mounted: measure, hold the reading position, move the
  // window if the view needs it, and hand a revealed row over.
  const measured = useRef<WindowEntry[] | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const same = snapshot.current;
    if (measured.current === entries && same.resetKey === resetKey && same.firstKey === firstKey && same.lastKey === lastKey && same.above === above) return;
    measured.current = entries;
    const prev = snapshot.current;
    // A scroll since the last report (the unread divider brought into view after the last
    // commit) unpins before anything sticks to the bottom.
    notice();
    const grew = measure(entries);
    if (prev.resetKey !== resetKey) {
      pinned.current = true;
    } else if (hold()) {
      // What you were reading stayed where it was: older messages and their loading row above it,
      // rows above it that grew or mounted again.
    } else if (firstKey !== prev.firstKey && lastKey === prev.lastKey && !pinned.current) {
      // Older messages loaded above, the row you were reading gone: keep the distance from the end.
      el.scrollTop = prev.top + (el.scrollHeight - prev.height);
    } else if (grew !== 0 && !pinned.current) {
      el.scrollTop += grew;
    }
    stick();
    snapshot.current = { resetKey, firstKey, lastKey, above, height: el.scrollHeight, top: el.scrollTop };
    report();
    const reveal = pendingReveal.current;
    const row = reveal && el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(reveal.key)}"]`);
    if (reveal && row) {
      pendingReveal.current = null;
      reveal.then(row);
      notice();
      report();
    }
    follow(false);
  });

  // Items mounted only to be measured leave the DOM shortly after, as the window is set around
  // the view again. (A run of looks that never measures them all stops: a safety, not a case.)
  const looks = useRef(0);
  const toTrim = enabled ? checked.unmeasured.length : 0;
  useEffect(() => {
    if (toTrim === 0) {
      looks.current = 0;
      return;
    }
    if (looks.current >= 20) return;
    const timer = setTimeout(() => {
      looks.current++;
      setTrims((t) => t + 1);
      latest.current.follow(false, true);
    }, TRIM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [toTrim, checked]);

  // Images loading, reactions, edits, a loading row, a resized window: stay pinned if pinned, and
  // otherwise keep what you are reading where it is. A scroll made in the same frame (bringing an
  // edited message into view) may not have reported yet, so look at the position first. Rows that
  // changed size are measured again.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      notice();
      const grew = measured.current ? latest.current.measure(measured.current) : 0;
      if (!hold() && grew !== 0 && !pinned.current) el.scrollTop += grew;
      stick();
      report();
      latest.current.follow(true);
    });
    observer.observe(content);
    observer.observe(el);
    const onAnimationEnd = () => {
      if (!settleAfterEntrance.current || !measured.current) return;
      settleAfterEntrance.current = false;
      latest.current.measure(measured.current);
    };
    content.addEventListener("animationend", onAnimationEnd);
    return () => {
      observer.disconnect();
      content.removeEventListener("animationend", onAnimationEnd);
    };
  }, [scrollRef, contentRef, notice, stick, report, hold]);

  const onScroll = useCallback(() => {
    notice();
    report();
    latest.current.follow(true);
  }, [notice, report]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    pinned.current = true;
    setWin((w) => (w.bottom ? w : { ...BOTTOM, ...heldByDom(), version: w.version + 1 }));
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    report();
  }, [scrollRef, report, heldByDom]);

  const isRemount = useCallback((key: string) => (
    mountedOnce.current.resetKey === resetKey && mountedOnce.current.keys.has(key) && !mountedNow.current.has(key)
  ), [resetKey]);

  const reveal = useCallback((key: string, then: (row: HTMLElement) => void) => {
    const row = scrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(key)}"]`);
    if (row) {
      then(row);
      return;
    }
    const { keyIndex, prefix: sums, n: count } = modelRef.current;
    const i = keyIndex.get(key);
    if (i === undefined) return;
    pendingReveal.current = { key, then };
    const [s, e] = rangeFor(sums, sums[i] - OVERSCAN, sums[i + 1] + OVERSCAN);
    const list = itemsRef.current;
    setWin((w) => ({
      bottom: false,
      startKey: list[s].key,
      endKey: e >= count ? null : list[e - 1].key,
      ...heldByDom(),
      version: w.version + 1,
    }));
  }, [scrollRef, heldByDom]);

  const itemTop = useCallback((key: string) => {
    const { keyIndex, prefix: sums } = modelRef.current;
    const i = keyIndex.get(key);
    const item = i === undefined ? undefined : itemsRef.current[i];
    if (i === undefined || !item) return null;
    return origin.current + sums[i] + (measureOf(item, i > 0 ? itemsRef.current[i - 1].key : "")?.gap ?? 0);
  }, []);

  return { ...state, scrollToBottom, onScroll, entries, isRemount, reveal, itemTop };
}
