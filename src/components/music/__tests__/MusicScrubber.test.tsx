import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { MusicCurrent } from "@/types/shared.js";

/**
 * The position bar (MusicScrubber, scrub.ts). jsdom has no layout and no frames: the bar's box,
 * the server's clock, performance.now and requestAnimationFrame are stood in for, so each frame
 * and each pointer move is stepped by hand.
 */

const clock = vi.hoisted(() => ({ server: 1_000_000, perf: 0 }));
vi.mock("@/stores/music/clock.js", () => ({ serverNow: () => clock.server }));

import { container, render, root, setupRender } from "@/test/render.js";
import { MusicScrubber } from "../MusicScrubber.js";
import { HOLD_MS, KEY_SETTLE_MS, KEY_STEP_MS } from "../scrub.js";

setupRender();

/** The bar's box: 14px thumb, so its center travels 300px from x = 107 to x = 407. */
const LEFT = 100;
const WIDTH = 314;
const xAt = (fraction: number) => LEFT + 7 + fraction * 300;
const DURATION = 200_000;

const entry = { id: "e1", source: "library" as const, sourceId: "t1", title: "T", artist: "A", durationMs: DURATION, addedBy: "u", addedByName: "u" };
const playingAt = (ms: number): MusicCurrent => ({ entry, startedAt: clock.server - ms, pausedAt: null, loading: false });

let frames: FrameRequestCallback[] = [];
/** Runs the frames due, as the display would after `ms`. */
function frame(ms = 16) {
  clock.server += ms;
  clock.perf += ms;
  const due = frames;
  frames = [];
  for (const f of due) f(clock.perf);
}

beforeEach(() => {
  clock.server = 1_000_000;
  clock.perf = 0;
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(performance, "now").mockImplementation(() => clock.perf);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("music-scrubber") ? ({ left: LEFT, width: WIDTH, top: 0, height: 14, right: LEFT + WIDTH, bottom: 14 } as DOMRect) : ({ left: 0, width: 0, top: 0, height: 0 } as DOMRect);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const bar = () => container.querySelector<HTMLElement>(".music-scrubber")!;
const time = () => container.querySelector(".music-progress-time")!.textContent;
/** How far along the fill shows, 0 to 1, from its transform. */
const filled = () => 1 + Number(/translateX\(([-\d.]+)%\)/.exec(container.querySelector<HTMLElement>(".music-scrubber-fill")!.style.transform)![1]) / 100;
const thumbX = () => Number(/translateX\(([-\d.]+)px\)/.exec(container.querySelector<HTMLElement>(".music-scrubber-thumb")!.style.transform)![1]);

function pointer(type: string, x: number, id = 1) {
  const init = { bubbles: true, cancelable: true, clientX: x, button: 0, pointerId: id };
  const event = typeof PointerEvent === "function" ? new PointerEvent(type, init) : Object.assign(new MouseEvent(type, init), { pointerId: id });
  bar().dispatchEvent(event);
}
const key = (type: "keydown" | "keyup", k: string) => bar().dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true }));

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("MusicScrubber", () => {
  it("follows a drag as the pointer moves, with no render or round trip, and seeks once when let go", () => {
    const seek = vi.fn(async () => {});
    let renders = 0;
    function Counted({ current }: { current: MusicCurrent }) {
      renders++;
      return <MusicScrubber current={current} onSeek={seek} />;
    }
    render(<Counted current={playingAt(60_000)} />);
    const rendered = renders;
    expect(time()).toBe("1:00");

    pointer("pointerdown", xAt(0.3));
    for (const [fraction, shown] of [[0.4, "1:20"], [0.5, "1:40"], [0.6, "2:00"]] as const) {
      pointer("pointermove", xAt(fraction));
      // Drawn in the move itself: no frame, no render, no store.
      expect(time()).toBe(shown);
      expect(bar().getAttribute("aria-valuetext")).toBe(shown);
      expect(filled()).toBeCloseTo(fraction, 5);
      expect(thumbX()).toBeCloseTo(fraction * 300, 1);
    }
    expect(seek).not.toHaveBeenCalled();
    expect(renders).toBe(rendered);

    pointer("pointerup", xAt(0.6));
    expect(seek).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenCalledWith(120_000);
    expect(renders).toBe(rendered);
  });

  it("seeks nothing for a press on the thumb that doesn't move it, and once for a click on the bar", () => {
    const seek = vi.fn(async () => {});
    render(<MusicScrubber current={playingAt(60_000)} onSeek={seek} />);
    pointer("pointerdown", xAt(0.3));
    pointer("pointerup", xAt(0.3));
    expect(seek).not.toHaveBeenCalled();

    pointer("pointerdown", xAt(0.75));
    expect(time()).toBe("2:30");
    pointer("pointerup", xAt(0.75));
    expect(seek).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenCalledWith(150_000);
  });

  it("drops a drag the pointer is taken from, without seeking", () => {
    const seek = vi.fn(async () => {});
    render(<MusicScrubber current={playingAt(60_000)} onSeek={seek} />);
    pointer("pointerdown", xAt(0.3));
    pointer("pointermove", xAt(0.8));
    pointer("pointercancel", xAt(0.8));
    expect(seek).not.toHaveBeenCalled();
    expect(time()).toBe("1:00");
  });

  it("holds the place let go of until the room's timeline gets there: no snap back to the old time", async () => {
    const answer = deferred();
    const seek = vi.fn(() => answer.promise);
    render(<MusicScrubber current={playingAt(60_000)} onSeek={seek} />);
    pointer("pointerdown", xAt(0.2));
    pointer("pointermove", xAt(0.6));
    pointer("pointerup", xAt(0.6));

    const shown: number[] = [];
    // The server takes 200ms to answer; the bar stays where it was let go.
    for (let t = 0; t < 200; t += 16) {
      frame();
      shown.push(filled());
    }
    expect(time()).toBe("2:00");
    // It answers: the seek takes effect 300ms ahead (the server's lead), so the room is just short
    // of 2:00 for that long, and the bar waits for it rather than stepping back.
    const answered = { entry, startedAt: clock.server + 300 - 120_000, pausedAt: null, loading: false };
    await act(async () => {
      root.render(<MusicScrubber current={answered} onSeek={seek} />);
      answer.resolve();
      await answer.promise;
    });
    for (let t = 0; t < 1500; t += 16) {
      frame();
      shown.push(filled());
    }
    expect(Math.min(...shown)).toBeCloseTo(0.6, 5);
    for (let i = 1; i < shown.length; i++) expect(shown[i]).toBeGreaterThanOrEqual(shown[i - 1]);
    expect(time()).toBe("2:01");
  });

  it("shows the room's place again if the server hasn't answered in a second", () => {
    render(<MusicScrubber current={playingAt(60_000)} onSeek={() => new Promise(() => {})} />);
    pointer("pointerdown", xAt(0.2));
    pointer("pointermove", xAt(0.6));
    pointer("pointerup", xAt(0.6));
    for (let t = 0; t < HOLD_MS - 50; t += 16) frame();
    expect(time()).toBe("2:00");
    for (let t = 0; t < 100; t += 16) frame();
    expect(time()).toBe("1:01");
  });

  it("glides between the clock's seconds, a frame at a time", () => {
    render(<MusicScrubber current={playingAt(60_000)} onSeek={async () => {}} />);
    const positions: number[] = [];
    const texts = new Set<string>();
    for (let i = 0; i < 64; i++) {
      frame(16);
      positions.push(filled());
      texts.add(time()!);
    }
    // 200 s over 300px is 1.5px a second: it moves in steps of a twentieth of a pixel, many times a
    // second, never jumping a second's worth.
    const steps = positions.slice(1).map((p, i) => p - positions[i]).filter((s) => s !== 0);
    expect(steps.length).toBeGreaterThanOrEqual(25);
    expect(steps.every((s) => s > 0 && s * 300 < 0.1)).toBe(true);
    expect(positions[positions.length - 1] - positions[0]).toBeCloseTo((63 * 16) / DURATION, 3);
    expect([...texts]).toEqual(["1:00", "1:01"]);
  });

  it("stands still while paused, and draws a new pause place at once", () => {
    const paused = (ms: number): MusicCurrent => ({ entry, startedAt: null, pausedAt: ms, loading: false });
    render(<MusicScrubber current={paused(30_000)} onSeek={async () => {}} />);
    expect(frames).toHaveLength(0);
    expect(time()).toBe("0:30");
    act(() => root.render(<MusicScrubber current={paused(90_000)} onSeek={async () => {}} />));
    expect(time()).toBe("1:30");
    expect(filled()).toBeCloseTo(0.45, 5);
  });

  it("moves at once with the arrow keys and sends one seek when they stop", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const seek = vi.fn(async () => {});
    render(<MusicScrubber current={playingAt(60_000)} onSeek={seek} />);
    // A held key repeats; a tap follows before the last one settled.
    key("keydown", "ArrowRight");
    key("keydown", "ArrowRight");
    key("keyup", "ArrowRight");
    vi.advanceTimersByTime(KEY_SETTLE_MS - 50);
    key("keydown", "ArrowRight");
    expect(time()).toBe("1:15");
    key("keyup", "ArrowRight");
    expect(seek).not.toHaveBeenCalled();
    vi.advanceTimersByTime(KEY_SETTLE_MS);
    expect(seek).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenCalledWith(60_000 + 3 * KEY_STEP_MS);

    key("keydown", "Home");
    key("keyup", "Home");
    vi.advanceTimersByTime(KEY_SETTLE_MS);
    expect(seek).toHaveBeenLastCalledWith(0);
    // Keys that aren't the bar's go on: Tab still leaves it, and its key coming up seeks nothing.
    key("keydown", "Tab");
    key("keyup", "Tab");
    vi.advanceTimersByTime(KEY_SETTLE_MS);
    expect(seek).toHaveBeenCalledTimes(2);
  });

  it("can't be moved while the track waits for its audio", () => {
    const seek = vi.fn(async () => {});
    render(<MusicScrubber current={{ entry, startedAt: null, pausedAt: null, loading: true }} onSeek={seek} />);
    expect(bar().getAttribute("aria-disabled")).toBe("true");
    expect(bar().tabIndex).toBe(-1);
    pointer("pointerdown", xAt(0.5));
    pointer("pointerup", xAt(0.5));
    key("keydown", "End");
    expect(seek).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Getting it ready");
  });

  it("lets go of a drag when the track changes under it", () => {
    const seek = vi.fn(async () => {});
    render(<MusicScrubber current={playingAt(60_000)} onSeek={seek} />);
    pointer("pointerdown", xAt(0.3));
    pointer("pointermove", xAt(0.9));
    const next = { entry: { ...entry, id: "e2" }, startedAt: clock.server + 1000, pausedAt: null, loading: false };
    act(() => root.render(<MusicScrubber current={next} onSeek={seek} />));
    expect(time()).toBe("0:00");
    pointer("pointerup", xAt(0.9));
    expect(seek).not.toHaveBeenCalled();
  });
});
