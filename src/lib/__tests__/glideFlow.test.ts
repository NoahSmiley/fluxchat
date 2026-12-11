import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLOW_FADE, glideFlow } from "../glideFlow.js";
import { DURATION, EASE_ENTER, EASE_EXIT, exitMs, POP_IN, POP_TIMING, REDUCED_MS, SCALE, TRAVEL } from "../motion.js";

const { fadeIn: FADE_IN, fadeOut: FADE_OUT } = FLOW_FADE;
const { duration: GLIDE_MS, easing: MOVE_EASING } = FLOW_FADE.move;

/**
 * jsdom has no layout and no Web Animations: a list stands in for layout (each element in the flow
 * sits 50px below the one before, in a container `shift` px down the page; a container marked
 * data-bottom stacks up from its foot instead, 10px apart, like the toasts' corner; a tracked
 * element can set its own size), and animate() records what it was asked to do.
 */
interface Call { el: HTMLElement; keyframes: Record<string, string[] | number[]>; options: KeyframeAnimationOptions; anim: FakeAnimation }
interface FakeAnimation { id: string; onfinish: (() => void) | null; cancel: () => void; finish: () => void; done: boolean }

let calls: Call[] = [];
/** How far a running glide shows each element from its place, as a browser's boxes include it. */
let midFlight = 0;
const sizes = new WeakMap<Element, { width: number; height: number }>();
const shifts = new WeakMap<Element, number>();
let stop: () => void = () => {};

function rectOf(el: Element): DOMRect {
  const parent = el.parentElement;
  const shift = shifts.get(el) ?? 0;
  if (!parent || el.matches("[data-root]")) return new DOMRect(0, shift, 400, 1000);
  const parentRect = rectOf(parent);
  if ((el as HTMLElement).style.position === "absolute") {
    return new DOMRect(parentRect.left + parseFloat((el as HTMLElement).style.left || "0"), parentRect.top + parseFloat((el as HTMLElement).style.top || "0"), 100, 40);
  }
  const inFlow = [...parent.children].filter((c) => (c as HTMLElement).style.position !== "absolute");
  const sizeOf = (c: Element) => sizes.get(c) ?? { width: 100, height: 40 };
  const size = sizeOf(el);
  if ((parent as HTMLElement).dataset.bottom !== undefined) {
    const below = inFlow.slice(inFlow.indexOf(el) + 1).reduce((sum, c) => sum + sizeOf(c).height + 10, 0);
    return new DOMRect(parentRect.left, parentRect.bottom - below - size.height, size.width, size.height);
  }
  const gliding = midFlight && calls.some((c) => c.el === el && c.keyframes.transform && !c.anim.done) ? midFlight : 0;
  return new DOMRect(parentRect.left, parentRect.top + shift + inFlow.indexOf(el) * 50 + gliding, size.width, size.height);
}

/** Enough of DOMMatrixReadOnly for a computed transform's 2D matrix (jsdom has none). */
class Matrix {
  a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
  constructor(text: string) {
    const n = /matrix\(([^)]+)\)/.exec(text)?.[1].split(",").map(Number);
    if (n) [this.a, this.b, this.c, this.d, this.e, this.f] = n;
  }
}

beforeEach(() => {
  calls = [];
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return rectOf(this);
  });
  Element.prototype.getAnimations = function (this: Element) {
    return calls.filter((c) => c.el === this && !c.anim.done).map((c) => c.anim) as unknown as Animation[];
  };
  Element.prototype.animate = function (this: HTMLElement, keyframes: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
    const anim: FakeAnimation = {
      id: "",
      onfinish: null,
      done: false,
      cancel() { this.done = true; },
      finish() { this.done = true; this.onfinish?.(); },
    };
    calls.push({ el: this, keyframes: keyframes as Record<string, string[]>, options: options as KeyframeAnimationOptions, anim });
    return anim as unknown as Animation;
  };
});

afterEach(() => {
  stop();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  // @ts-expect-error jsdom has none; the tests put them there
  delete Element.prototype.animate;
  // @ts-expect-error as above
  delete Element.prototype.getAnimations;
});

/** A list of tracked items in a root, with flow mode on it. */
function list(names: string[], opts: Parameters<typeof glideFlow>[1] = {}, attr = "") {
  const root = document.createElement("div");
  root.dataset.root = "";
  for (const name of names) root.append(item(name, attr));
  document.body.append(root);
  stop = glideFlow(root, opts);
  return root;
}

function item(name: string, attr = "") {
  const el = document.createElement("div");
  el.id = name;
  el.dataset.glide = attr;
  el.textContent = name;
  return el;
}

const byId = (id: string) => document.getElementById(id)!;
const flush = () => new Promise((r) => setTimeout(r, 0));
const transformsOf = (el: Element) => calls.filter((c) => c.el === el && c.keyframes.transform).map((c) => c.keyframes.transform);
const fadesOf = (el: Element) => calls.filter((c) => c.el === el && c.keyframes.opacity);

describe("glideFlow", () => {
  it("leaves what is there when it's installed as it is", async () => {
    list(["a", "b", "c"]);
    await flush();
    expect(calls).toEqual([]);
  });

  it("slides moved elements from where they were, on Glide's duration and curve", async () => {
    const root = list(["a", "b", "c"]);
    root.prepend(byId("c"));
    await flush();
    expect(transformsOf(byId("c"))).toEqual([["translate(0px, 100px)", "translate(0px, 0px)"]]);
    expect(transformsOf(byId("a"))).toEqual([["translate(0px, -50px)", "translate(0px, 0px)"]]);
    expect(transformsOf(byId("b"))).toEqual([["translate(0px, -50px)", "translate(0px, 0px)"]]);
    expect(calls.every((c) => c.options.duration === GLIDE_MS && c.options.easing === MOVE_EASING)).toBe(true);
    // React moving a node takes it out and puts it back: it isn't left behind as a copy.
    expect(root.querySelector("[data-glide-ghost]")).toBeNull();
  });

  it("fades a new element in where it lands, rising 8px", async () => {
    const root = list(["a", "b"]);
    root.append(item("c"));
    await flush();
    expect(transformsOf(byId("c"))).toEqual([["translate(0px, 8px)", "translate(0px, 0px)"]]);
    expect(fadesOf(byId("c")).map((c) => [c.keyframes.opacity, c.options])).toEqual([[[0, 1], FADE_IN]]);
    expect(transformsOf(byId("a"))).toEqual([]);
  });

  it("leaves a copy where a removed element was, under the rest, fading out, and then takes it away", async () => {
    const root = list(["a", "b", "c"]);
    root.style.isolation = "isolate";
    byId("b").remove();
    await flush();
    const copy = root.querySelector<HTMLElement>("[data-glide-ghost]")!;
    expect(copy.textContent).toBe("b");
    expect(copy.dataset.glide).toBeUndefined();
    expect([copy.style.position, copy.style.top, copy.style.width, copy.style.height, copy.style.zIndex]).toEqual(["absolute", "50px", "100px", "40px", "-1"]);
    // Nothing reaches it as it goes: no clicks, focus or reading.
    expect([copy.style.pointerEvents, copy.inert]).toEqual(["none", true]);
    const fade = fadesOf(copy)[0];
    expect(fade.options).toEqual(FADE_OUT);
    // The rest close over its place.
    expect(transformsOf(byId("c"))).toEqual([["translate(0px, 50px)", "translate(0px, 0px)"]]);
    fade.anim.finish();
    expect(copy.isConnected).toBe(false);
  });

  it("lifts an element AnimatedList keeps as leaving out of the flow, fading where it was", async () => {
    const root = list(["a", "b", "c"]);
    byId("b").dataset.state = "exiting";
    await flush();
    const b = byId("b");
    expect([b.style.position, b.style.top, b.style.pointerEvents]).toEqual(["absolute", "50px", "none"]);
    expect(fadesOf(b)[0].options).toEqual(FADE_OUT);
    expect(transformsOf(byId("c"))).toEqual([["translate(0px, 50px)", "translate(0px, 0px)"]]);
    expect(root.querySelector("[data-glide-ghost]")).toBeNull();
  });

  it("scales an element marked scale from the size it had, about its middle", async () => {
    list(["a"], {}, "scale");
    sizes.set(byId("a"), { width: 200, height: 80 });
    byId("a").textContent = "a, larger";
    await flush();
    expect(transformsOf(byId("a"))).toEqual([["translate(-50px, -20px) scale(0.5, 0.5)", "translate(0px, 0px) scale(1, 1)"]]);
  });

  it("counts positions within each element's container: a container moving as a whole moves nothing", async () => {
    const root = list([]);
    const row = document.createElement("div");
    row.append(item("x"), item("y"));
    root.append(row);
    await flush();
    calls = [];
    // Something above the row arrives: the row moves down, its items with it, at once.
    shifts.set(row, 30);
    root.prepend(document.createElement("p"));
    await flush();
    expect(calls).toEqual([]);
  });

  it("moves only what can move: a part marked slide comes and goes as it is", async () => {
    const root = list(["a"]);
    root.append(item("add", "slide"));
    await flush();
    expect(calls.filter((c) => c.el === byId("add"))).toEqual([]);
    root.insertBefore(item("b"), byId("add"));
    await flush();
    expect(transformsOf(byId("add"))).toEqual([["translate(0px, -50px)", "translate(0px, 0px)"]]);
    byId("add").remove();
    await flush();
    expect(root.querySelector("[data-glide-ghost]")).toBeNull();
  });

  it("lets a glide still on its way to the same place go on when something else changes", async () => {
    const root = list(["a", "b", "c"]);
    root.prepend(byId("c"));
    await flush();
    const first = calls.filter((c) => c.keyframes.transform).map((c) => c.anim);
    expect(first).toHaveLength(3);
    // Mid-flight, each shows 20px from where it's going.
    midFlight = 20;
    vi.stubGlobal("DOMMatrixReadOnly", Matrix);
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
      const moving = calls.some((c) => c.el === el && c.keyframes.transform && !c.anim.done);
      const style = real(el);
      return new Proxy(style, { get: (t, k) => (k === "transform" ? (moving ? "matrix(1, 0, 0, 1, 0, 20)" : "none") : Reflect.get(t, k)) });
    });
    root.append(item("d"));
    await flush();
    expect(first.every((a) => !a.done)).toBe(true);
    expect(transformsOf(byId("d"))).toEqual([["translate(0px, 8px)", "translate(0px, 0px)"]]);
    midFlight = 0;
    vi.unstubAllGlobals();
  });

  it("counted from the bottom right, a stack that grows up from its corner moves the way it grows", async () => {
    const root = document.createElement("div");
    root.dataset.root = "";
    const stack = document.createElement("div");
    stack.dataset.bottom = "";
    stack.append(item("a"), item("b"));
    root.append(stack);
    document.body.append(root);
    stop = glideFlow(stack, { anchor: "end" });
    // The one at the foot only grows: it stays where it is, and the one above it moves up.
    sizes.set(byId("b"), { width: 100, height: 70 });
    byId("b").textContent = "b, with more to say";
    await flush();
    expect(transformsOf(byId("b"))).toEqual([]);
    expect(transformsOf(byId("a"))).toEqual([["translate(0px, 30px)", "translate(0px, 0px)"]]);
  });

  it("lands what arrives in its first moments as it is, with settle", async () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const root = list(["a"], { settle: 1500 });
    root.append(item("b"));
    await flush();
    expect(calls).toEqual([]);
    now = 2600;
    root.append(item("c"));
    await flush();
    expect(transformsOf(byId("c"))).toEqual([["translate(0px, 8px)", "translate(0px, 0px)"]]);
  });

  it("under reduced motion moves nothing: new ones fade in 90ms, removed ones go at once", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce") }));
    const root = list(["a", "b", "c"]);
    root.prepend(byId("c"));
    root.append(item("d"));
    byId("a").remove();
    await flush();
    expect(calls.filter((c) => c.keyframes.transform)).toEqual([]);
    expect(fadesOf(byId("d")).map((c) => [c.options.duration, c.options.delay])).toEqual([[90, 0]]);
    expect(root.querySelector("[data-glide-ghost]")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("does nothing where the page can't animate", () => {
    // @ts-expect-error as in a test environment without Web Animations
    delete Element.prototype.animate;
    const root = document.createElement("div");
    expect(glideFlow(root)).toBeTypeOf("function");
  });
});

/** The keyframes of the arrivals and departures the motions play (as Keyframe lists). */
const playedOn = (el: Element) => calls
  .filter((c) => c.el === el && Array.isArray(c.keyframes))
  .map((c) => ({ frames: c.keyframes as unknown as Keyframe[], options: c.options, anim: c.anim }));

describe("glideFlow's motions (docs/MOTION.md): nothing just fades", () => {
  it("drop: a new row drops in from 12px above, opacity riding along, on the arriving timing", async () => {
    const root = list(["a", "b"], { motion: "drop" });
    root.append(item("c"));
    await flush();
    const [arrive] = playedOn(byId("c"));
    expect(arrive.frames[0]).toMatchObject({ translate: `0px ${-TRAVEL.list}px`, opacity: 0 });
    expect(arrive.frames.slice(-1)[0]).toMatchObject({ translate: "0px 0px", opacity: 1 });
    expect(arrive.options).toMatchObject({ duration: DURATION.enter, easing: EASE_ENTER });
    expect(fadesOf(byId("c"))).toEqual([]);
  });

  it("drop: a removed row slides back up where it was, on the leaving timing, and its copy goes when it ends", async () => {
    const root = list(["a", "b", "c"], { motion: "drop" });
    byId("b").remove();
    await flush();
    const copy = root.querySelector<HTMLElement>("[data-glide-ghost]")!;
    const [leave] = playedOn(copy);
    expect(leave.frames.slice(-1)[0]).toMatchObject({ translate: `0px ${-TRAVEL.list}px` });
    expect(leave.options).toMatchObject({ duration: exitMs(DURATION.enter), easing: EASE_EXIT, fill: "forwards" });
    // A row is see-through and the rows below slide over its place: it's gone by halfway.
    expect(fadesOf(copy).map((c) => [c.keyframes.opacity[1], c.options.duration])).toEqual([["0", exitMs(DURATION.enter) / 2]]);
    // The rest close over its place, on the arriving timing.
    expect(calls.filter((c) => c.el === byId("c") && c.keyframes.transform).map((c) => c.options.duration)).toEqual([DURATION.enter]);
    expect(copy.isConnected).toBe(true);
    leave.anim.finish();
    expect(copy.isConnected).toBe(false);
  });

  it("pop: a new chip pops in 0.6 to 1.05 to 1, and one taken away shrinks", async () => {
    const root = list(["a", "b"], { motion: "pop" });
    root.append(item("c"));
    byId("a").remove();
    await flush();
    expect(playedOn(byId("c"))[0]).toMatchObject({ frames: POP_IN, options: POP_TIMING });
    const copy = root.querySelector<HTMLElement>("[data-glide-ghost]")!;
    expect(playedOn(copy)[0].frames.slice(-1)[0]).toMatchObject({ scale: String(SCALE.pop), opacity: "0" });
  });

  it("edge: a toast slides in from the right edge, all of its width, and back out there", async () => {
    const root = list(["a"], { motion: "edge" });
    root.append(item("b"));
    byId("a").dataset.state = "exiting";
    await flush();
    expect(playedOn(byId("b"))[0].frames[0]).toMatchObject({ translate: "calc(100% + 16px) 0px" });
    expect(playedOn(byId("a"))[0].frames.slice(-1)[0]).toMatchObject({ translate: "calc(100% + 16px) 0px" });
    // Opaque all the way: a see-through toast would read as a fade.
    expect([...playedOn(byId("a")), ...playedOn(byId("b"))].some((p) => p.frames.some((f) => "opacity" in f))).toBe(false);
  });

  it("under reduced motion nothing travels: arrivals crossfade in a frame, leavers go at once", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce") }));
    const root = list(["a", "b"], { motion: "drop" });
    root.append(item("c"));
    byId("a").remove();
    await flush();
    expect(calls.filter((c) => c.keyframes.transform || Array.isArray(c.keyframes))).toEqual([]);
    expect(fadesOf(byId("c")).map((c) => c.options.duration)).toEqual([REDUCED_MS]);
    expect(root.querySelector("[data-glide-ghost]")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("while paused (a drag moving the rows itself), changes land as they are", async () => {
    let dragging = true;
    const root = list(["a", "b", "c"], { motion: "drop", paused: () => dragging });
    root.prepend(byId("c"));
    root.append(item("d"));
    await flush();
    expect(calls).toEqual([]);
    dragging = false;
    root.append(item("e"));
    await flush();
    expect(playedOn(byId("e"))).toHaveLength(1);
  });
});
