import { serverNow } from "@/stores/music/clock.js";
import { shownPosition } from "@/stores/music/sync.js";
import type { MusicCurrent } from "@/types/shared.js";
import { formatTime } from "./format.js";

/**
 * The Music tab's position bar, outside React (MusicScrubber draws it). Every frame it shows where
 * the room is, read from the clock, so the thumb glides rather than stepping each second. A drag
 * moves it under the pointer as the pointer moves, and sends one seek when it is let go; so does a
 * click on the bar. The place let go of stays shown until the room's timeline gets there (the
 * server answered and the seek's lead has passed), or HOLD_MS at most, so the thumb never goes
 * back to the old time while the server catches up. Nothing in a drag waits on the server, the
 * store or a render: the thumb and fill move by transform and the time is written in place.
 */

/** The longest a released place is shown before the room's own is again. */
export const HOLD_MS = 1000;
/** Arrow keys move this far; Page Up and Page Down a tenth of the track; Home and End go to its ends. */
export const KEY_STEP_MS = 5000;
/** Arrow taps close together are one seek, sent once they have stopped for this long. */
export const KEY_SETTLE_MS = 250;

/** Where on the bar `x` points, 0 to 1: the thumb's center travels from half a thumb in from each end. */
function fractionAt(x: number, left: number, width: number, thumb: number): number {
  const travel = width - thumb;
  if (travel <= 0) return 0;
  return Math.min(Math.max((x - left - thumb / 2) / travel, 0), 1);
}

/** Where a key takes the bar from `from`, or null for a key that doesn't move it. */
function keyTarget(key: string, from: number, duration: number): number | null {
  const at = (ms: number) => Math.min(Math.max(ms, 0), duration);
  switch (key) {
    case "ArrowRight":
    case "ArrowUp":
      return at(from + KEY_STEP_MS);
    case "ArrowLeft":
    case "ArrowDown":
      return at(from - KEY_STEP_MS);
    case "PageUp":
      return at(from + duration / 10);
    case "PageDown":
      return at(from - duration / 10);
    case "Home":
      return 0;
    case "End":
      return duration;
    default:
      return null;
  }
}

/** A place let go of, shown until the room's catches up with it. */
interface Hold {
  value: number;
  entryId: string;
  /** performance.now() past which the room's place shows again regardless. */
  until: number;
  /** The server has answered the seek. */
  answered: boolean;
  seq: number;
}

/** What a hold shows, given the room's place now; null once it is over. */
function heldPosition(hold: Hold, entryId: string, room: number, now: number): number | null {
  if (hold.entryId !== entryId || now >= hold.until) return null;
  if (hold.answered && room >= hold.value) return null;
  return hold.value;
}

interface ScrubberParts {
  bar: HTMLElement;
  fill: HTMLElement;
  thumb: HTMLElement;
  time: HTMLElement;
}

interface Drag {
  pointerId: number;
  left: number;
  width: number;
  /** Where on the thumb it was taken, so it doesn't jump to center under the pointer. */
  grab: number;
  value: number;
  moved: boolean;
}

/** A pointer event's parts the bar uses. */
interface PointerLike {
  pointerId: number;
  clientX: number;
  button?: number;
}

export class Scrubber {
  private current: MusicCurrent | null = null;
  private drag: Drag | null = null;
  private keyed: number | null = null;
  private hold: Hold | null = null;
  private seq = 0;
  private width = 0;
  private thumbWidth = 14;
  private shown = { fraction: Number.NaN, text: "" };
  private frame = 0;
  private keyTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly parts: ScrubberParts,
    private readonly seek: (ms: number) => Promise<void>,
    private readonly clock: () => number = serverNow,
  ) {}

  private get duration() {
    return Math.max(this.current?.entry.durationMs ?? 0, 1);
  }

  private get playing() {
    return !!this.current && this.current.startedAt !== null && !this.current.loading;
  }

  /** The room's track as it now stands. A different track ends a drag, a key scrub and a hold. */
  update(current: MusicCurrent) {
    if (current === this.current) return;
    const changed = current.entry.id !== this.current?.entry.id;
    this.current = current;
    if (changed || current.loading) {
      clearTimeout(this.keyTimer);
      this.keyed = null;
      this.endDrag();
      if (changed) this.hold = null;
    }
    this.paint(true);
    this.run();
  }

  /** The bar's size, after a layout change. */
  measure() {
    this.width = this.parts.bar.getBoundingClientRect().width;
    this.thumbWidth = this.parts.thumb.offsetWidth || this.thumbWidth;
    this.paint(true);
  }

  /** What the bar shows now: a drag's or a key's place, a held one, else the room's. */
  value(): number {
    if (this.drag) return this.drag.value;
    if (this.keyed !== null) return this.keyed;
    const room = shownPosition(this.current, this.clock());
    if (this.hold && this.current) {
      const held = heldPosition(this.hold, this.current.entry.id, room, performance.now());
      if (held !== null) return held;
      this.hold = null;
    }
    return room;
  }

  /** Draws `ms`: the thumb and fill by transform, the time and its spoken value when the second changes. */
  private draw(ms: number, force = false) {
    const fraction = Math.min(Math.max(ms / this.duration, 0), 1);
    // Under a twentieth of a pixel is no move.
    if (force || Math.abs(fraction - this.shown.fraction) * Math.max(this.width, 1) >= 0.05 || this.width === 0) {
      this.shown.fraction = fraction;
      const x = fraction * Math.max(this.width - this.thumbWidth, 0);
      this.parts.thumb.style.transform = `translateX(${x.toFixed(2)}px)`;
      this.parts.fill.style.transform = `translateX(${((fraction - 1) * 100).toFixed(3)}%)`;
    }
    const text = formatTime(ms);
    if (force || text !== this.shown.text) {
      this.shown.text = text;
      this.parts.time.textContent = text;
      this.parts.bar.setAttribute("aria-valuenow", String(Math.floor(ms / 1000) * 1000));
      this.parts.bar.setAttribute("aria-valuetext", text);
    }
  }

  private paint(force = false) {
    this.draw(this.value(), force);
  }

  /** Frames while the room plays or a hold stands; otherwise none. */
  private run() {
    if (this.frame || this.disposed || typeof requestAnimationFrame !== "function") return;
    if (!this.playing && !this.hold) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (!this.drag && this.keyed === null) this.paint();
      this.run();
    });
  }

  private valueAt(x: number, drag: Drag) {
    return fractionAt(x - drag.grab, drag.left, drag.width, this.thumbWidth) * this.duration;
  }

  /** A press on the bar: on the thumb it takes hold of it; elsewhere the thumb comes to the pointer. */
  pointerDown(e: PointerLike, box: { left: number; width: number }): boolean {
    if (!this.current || this.current.loading || (e.button ?? 0) !== 0) return false;
    clearTimeout(this.keyTimer);
    this.keyed = null;
    const at = this.value();
    const center = box.left + this.thumbWidth / 2 + (at / this.duration) * Math.max(box.width - this.thumbWidth, 0);
    const onThumb = Math.abs(e.clientX - center) <= this.thumbWidth / 2;
    this.width = box.width;
    this.drag = { pointerId: e.pointerId, left: box.left, width: box.width, grab: onThumb ? e.clientX - center : 0, value: at, moved: !onThumb };
    if (!onThumb) this.drag.value = this.valueAt(e.clientX, this.drag);
    this.parts.bar.dataset.dragging = "";
    this.draw(this.drag.value, true);
    return true;
  }

  pointerMove(e: PointerLike) {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const value = this.valueAt(e.clientX, drag);
    if (value === drag.value) return;
    drag.value = value;
    drag.moved = true;
    this.draw(value);
  }

  /** Let go: one seek, to where it was let go (none for a press on the thumb that didn't move it). */
  pointerUp(e: PointerLike) {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    this.endDrag();
    if (drag.moved) this.commit(this.valueAt(e.clientX, drag));
    else this.paint(true);
  }

  /** The pointer was taken away (cancelled, capture lost): no seek, the room's place again. */
  cancel(pointerId: number) {
    if (this.drag?.pointerId !== pointerId) return;
    this.endDrag();
    this.paint(true);
    this.run();
  }

  private endDrag() {
    this.drag = null;
    delete this.parts.bar.dataset.dragging;
  }

  /** A key on the bar: moves it at once, and seeks once the keys stop (keyUp). True if it was one. */
  keyDown(key: string): boolean {
    if (!this.current || this.current.loading || this.drag) return false;
    const to = keyTarget(key, this.keyed ?? this.value(), this.duration);
    if (to === null) return false;
    clearTimeout(this.keyTimer);
    this.keyed = to;
    this.draw(to, true);
    return true;
  }

  keyUp(key: string) {
    if (this.keyed === null || keyTarget(key, 0, 1) === null) return;
    clearTimeout(this.keyTimer);
    this.keyTimer = setTimeout(() => this.flushKeys(), KEY_SETTLE_MS);
  }

  /** Sends a key scrub's seek now (focus leaving, or the bar going). */
  flushKeys() {
    clearTimeout(this.keyTimer);
    if (this.keyed === null) return;
    const to = this.keyed;
    this.keyed = null;
    this.commit(to);
  }

  private commit(ms: number) {
    const value = Math.round(Math.min(Math.max(ms, 0), this.duration));
    const seq = ++this.seq;
    this.hold = { value, entryId: this.current!.entry.id, until: performance.now() + HOLD_MS, answered: false, seq };
    this.draw(value, true);
    this.run();
    const answered = () => {
      if (this.hold?.seq === seq) this.hold.answered = true;
    };
    this.seek(value).then(answered, answered);
  }

  dispose() {
    this.flushKeys();
    this.disposed = true;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }
}
