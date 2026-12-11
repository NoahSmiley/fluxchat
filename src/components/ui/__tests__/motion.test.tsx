import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { Mic, MicOff } from "lucide-react";
import { container, render, root, setupRender } from "@/test/render.js";
import { Appear, Badge, IconButton, RollingCount, SlideSwap, sideInOrder } from "@/components/ui/index.js";
import { markGone, slideOutInPlace } from "@/lib/leaving.js";
import { DURATION, EASE_EXIT, exitMs, TRAVEL } from "@/lib/motion.js";

/**
 * The motion helpers (docs/MOTION.md). jsdom has no layout and no Web Animations: animations are
 * stood in for (getAnimations, animate) and finished by hand, so these check that exits run to
 * their end before anything is taken away, that only changes move, and that reduced motion moves
 * nothing.
 */

setupRender();

const rerender = (node: ReactNode) => act(() => root.render(node));
let reduced = false;

beforeEach(() => {
  reduced = false;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduced && query.includes("reduce") }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  // @ts-expect-error jsdom has none; the tests put them there
  delete Element.prototype.getAnimations;
  // @ts-expect-error as above
  delete Element.prototype.animate;
});

/** An exit animation on whatever is closing, finished when the test says so. */
function exitsRunUntilFinished() {
  let finish = () => {};
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  Element.prototype.getAnimations = function (this: Element) {
    return (this as HTMLElement).dataset?.state === "closed"
      ? [{ finished, effect: { getComputedTiming: () => ({ endTime: 140 }) } } as unknown as Animation]
      : [];
  };
  return () => act(async () => {
    finish();
    await finished;
  });
}

describe("Appear", () => {
  const note = (text: string | null) => (
    <Appear show={text !== null}>{text !== null && <p className="note">{text}</p>}</Appear>
  );

  it("keeps a leaving element until its exit animation has finished, showing what it showed last", async () => {
    const finish = exitsRunUntilFinished();
    render(note("Reconnecting"));
    rerender(note(null));
    const leaving = container.querySelector<HTMLElement>(".note")!;
    expect(leaving.dataset.state).toBe("closed");
    expect(leaving.textContent).toBe("Reconnecting");
    // Out of reach while it goes.
    expect(leaving.hasAttribute("inert")).toBe(true);
    await act(async () => {});
    expect(container.querySelector(".note")).not.toBeNull();
    await finish();
    expect(container.querySelector(".note")).toBeNull();
  });

  it("takes it away at once when nothing animates (reduced motion: no exit runs)", async () => {
    reduced = true;
    Element.prototype.getAnimations = () => [];
    render(note("Reconnecting"));
    rerender(note(null));
    await act(async () => {});
    expect(container.querySelector(".note")).toBeNull();
  });

  it("marks only what arrives after it mounted: what's there from the start lands as it is", () => {
    render(note("A reply"));
    expect(container.querySelector<HTMLElement>(".note")!.dataset.arrived).toBeUndefined();
    rerender(note(null));
    rerender(note("Another reply"));
    expect(container.querySelector<HTMLElement>(".note")!.dataset.arrived).toBe("");
    expect(container.querySelector<HTMLElement>(".note")!.dataset.state).toBe("open");
  });
});

describe("SlideSwap", () => {
  interface Played { el: HTMLElement; frames: Keyframe[]; options: KeyframeAnimationOptions; anim: { onfinish: (() => void) | null } }
  let played: Played[] = [];
  beforeEach(() => {
    played = [];
    Element.prototype.getAnimations = () => [];
    Element.prototype.animate = function (this: HTMLElement, frames: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
      const anim = { id: "", onfinish: null, cancel() {} };
      played.push({ el: this, frames: frames as Keyframe[], options: options as KeyframeAnimationOptions, anim });
      return anim as unknown as Animation;
    };
  });
  const tabs = (key: string) => (
    <div className="frame">
      <SlideSwap swapKey={key} from={sideInOrder(["first", "second"], "x")} className="page"><p>{key}</p></SlideSwap>
    </div>
  );

  it("slides the next sibling in from its side as a copy of the last slides out the other way, then drops the copy", () => {
    render(tabs("first"));
    expect(played).toEqual([]);
    rerender(tabs("second"));
    const copy = container.querySelector<HTMLElement>("[data-glide-ghost]")!;
    expect(copy.textContent).toBe("first");
    expect([copy.inert, copy.getAttribute("aria-hidden"), copy.style.position]).toEqual([true, "true", "absolute"]);
    const page = container.querySelector<HTMLElement>(".page:not([data-glide-ghost])")!;
    const enter = played.find((p) => p.el === page)!;
    expect(enter.frames[0]).toMatchObject({ transform: `translate(${TRAVEL.tab}px, 0px)`, opacity: 0 });
    expect(enter.options).toMatchObject({ duration: DURATION.enter });
    const leave = played.find((p) => p.el === copy)!;
    expect(leave.frames.slice(-1)[0]).toMatchObject({ transform: `translate(${-TRAVEL.tab}px, 0px)` });
    // Pages are see-through: the copy is gone by halfway, and the new page shows from a fifth.
    expect(played.filter((p) => p.el === copy).map((p) => p.options.duration)).toEqual([exitMs(DURATION.enter), exitMs(DURATION.enter) / 2]);
    expect(enter.frames.find((f) => f.offset === 0.2)).toMatchObject({ opacity: 0 });
    expect(leave.options).toMatchObject({ duration: exitMs(DURATION.enter), easing: EASE_EXIT });
    leave.anim.onfinish?.();
    expect(copy.isConnected).toBe(false);
  });

  it("under reduced motion switches at once, with no copy and nothing moving", () => {
    reduced = true;
    render(tabs("first"));
    rerender(tabs("second"));
    expect(played).toEqual([]);
    expect(container.querySelector("[data-glide-ghost]")).toBeNull();
  });
});

describe("leaving in place (a deleted message)", () => {
  it("leaves a copy where the row was, sliding out, only for what was deleted", async () => {
    const frames: Keyframe[][] = [];
    let anim: { onfinish: (() => void) | null } = { onfinish: null };
    Element.prototype.animate = function (f: Keyframe[] | PropertyIndexedKeyframes | null) {
      frames.push(f as Keyframe[]);
      anim = { onfinish: null };
      return anim as unknown as Animation;
    };
    const list = document.createElement("div");
    list.innerHTML = '<div id="a">a</div><div id="b">b</div><div id="c">c</div>';
    document.body.append(list);
    // Scrolled away (not deleted): it just goes.
    const a = list.querySelector<HTMLElement>("#a")!;
    slideOutInPlace(a, "a");
    a.remove();
    // Deleted: it slides out where it was.
    markGone("b");
    const b = list.querySelector<HTMLElement>("#b")!;
    slideOutInPlace(b, "b");
    b.remove();
    await Promise.resolve();
    expect([...list.children].map((n) => n.textContent)).toEqual(["b", "c"]);
    expect(frames).toHaveLength(1);
    expect(frames[0].slice(-1)[0]).toMatchObject({ transform: `translateX(${-TRAVEL.tab}px)`, opacity: 0 });
    anim.onfinish?.();
    expect([...list.children].map((n) => n.textContent)).toEqual(["c"]);
    list.remove();
  });
});

describe("counts and icons that change", () => {
  it("roll their digits up as a count goes up and down as it goes down; the text is only the number", () => {
    render(<RollingCount value={1} />);
    const roll = () => container.querySelector<HTMLElement>(".ui-roll")!;
    expect(roll().dataset.roll).toBeUndefined();
    rerender(<RollingCount value={2} />);
    expect([roll().dataset.roll, roll().dataset.from, roll().textContent]).toEqual(["up", "1", "2"]);
    rerender(<RollingCount value={1} />);
    expect([roll().dataset.roll, roll().dataset.from, roll().textContent]).toEqual(["down", "2", "1"]);
  });

  it("a badge's count rolls, capped as before", () => {
    render(<Badge count={98} tone="mention" />);
    rerender(<Badge count={120} tone="mention" />);
    expect(container.querySelector(".ui-badge")!.textContent).toBe("99+");
    expect(container.querySelector<HTMLElement>(".ui-roll")!.dataset.from).toBe("98");
  });

  it("an icon button's icon turns in when it becomes another (muting), not when it first shows", () => {
    render(<IconButton label="Mute" icon={<Mic />} />);
    expect(container.querySelector("svg")!.hasAttribute("data-turn")).toBe(false);
    rerender(<IconButton label="Unmute" icon={<MicOff />} />);
    expect(container.querySelector("svg")!.hasAttribute("data-turn")).toBe(true);
  });
});
