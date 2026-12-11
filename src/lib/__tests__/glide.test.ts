import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DROP, glide, GLIDE_MS, MOVE_EASING } from "../glide.js";
import { DURATION, EASE_EXIT, exitMs, POP_IN, REDUCED_MS, SCALE } from "../motion.js";

/**
 * The sidebar's rows coming and going (Glide): a new one drops into place from just above, a
 * leaving one slides back up where it was under the rows closing over it, a room's faces pop. jsdom
 * has no layout and no Web Animations: rows stack 40px apart in their scope, and animate() records
 * what it was asked.
 */

interface Call { el: HTMLElement; keyframes: unknown; options: KeyframeAnimationOptions; anim: { id: string; onfinish: (() => void) | null; finish: () => void } }
let calls: Call[] = [];
let stop: () => void = () => {};
let reduced = false;

function rectOf(el: Element): DOMRect {
  if (el.matches("[data-root], [data-glide-scope]")) return new DOMRect(0, 0, 248, 800);
  const html = el as HTMLElement;
  if (html.style.position === "absolute") return new DOMRect(0, parseFloat(html.style.top || "0"), 248, 40);
  const inFlow = [...(el.parentElement?.children ?? [])].filter((c) => (c as HTMLElement).style.position !== "absolute");
  return new DOMRect(0, inFlow.indexOf(el) * 40, 248, 40);
}

beforeEach(() => {
  calls = [];
  reduced = false;
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: reduced && q.includes("reduce") }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return rectOf(this); });
  Element.prototype.getAnimations = () => [];
  Element.prototype.animate = function (this: HTMLElement, keyframes: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
    const anim = { id: "", onfinish: null as (() => void) | null, finish() { this.onfinish?.(); }, cancel() {} };
    calls.push({ el: this, keyframes, options: options as KeyframeAnimationOptions, anim });
    return anim as unknown as Animation;
  };
});

afterEach(() => {
  stop();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // @ts-expect-error jsdom has none; the tests put them there
  delete Element.prototype.animate;
  // @ts-expect-error as above
  delete Element.prototype.getAnimations;
});

function sidebar(rows: string[]) {
  const root = document.createElement("aside");
  root.dataset.root = "";
  const scope = document.createElement("div");
  scope.dataset.glideScope = "";
  for (const name of rows) scope.append(row(name));
  root.append(scope);
  document.body.append(root);
  stop = glide(root);
  return scope;
}

function row(name: string, kind = "") {
  const el = document.createElement("div");
  el.id = name;
  el.dataset.glide = kind;
  el.textContent = name;
  return el;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const on = (el: Element) => calls.filter((c) => c.el === el);

describe("Glide's rows (docs/MOTION.md)", () => {
  it("drops a new last row into place from just above, on the arriving timing, opacity riding along", async () => {
    const scope = sidebar(["a", "b"]);
    scope.append(row("new"));
    await flush();
    const [move, fade] = on(document.getElementById("new")!);
    expect(move.keyframes).toEqual({ transform: [`translateY(${-DROP}px)`, "translateY(0)"] });
    expect(move.options).toMatchObject({ duration: GLIDE_MS, easing: MOVE_EASING });
    expect(fade.keyframes).toEqual({ opacity: [0, 1] });
    expect(fade.options.duration).toBeLessThan(GLIDE_MS);
    expect(fade.options.delay ?? 0).toBe(0);
  });

  it("slides a removed row back up where it was, under the rows closing over its place, not just fading", async () => {
    const scope = sidebar(["a", "b", "c"]);
    document.getElementById("b")!.remove();
    await flush();
    const copy = scope.querySelector<HTMLElement>("[data-glide-ghost]")!;
    const leave = on(copy).find((c) => Array.isArray(c.keyframes))!;
    const frames = leave.keyframes as Keyframe[];
    expect(frames.slice(-1)[0]).toMatchObject({ translate: `0px ${-DROP}px`, opacity: "0" });
    expect(frames.find((f) => f.offset === 0.5)).toMatchObject({ opacity: "1" });
    expect(leave.options).toMatchObject({ duration: exitMs(DURATION.enter), easing: EASE_EXIT });
    expect(copy.style.zIndex).toBe("-1");
    expect(on(document.getElementById("c")!)[0].keyframes).toEqual({ transform: ["translateY(40px)", "translateY(0)"] });
    leave.anim.finish();
    expect(copy.isConnected).toBe(false);
  });

  it("pops a room's faces in, and shrinks them away", async () => {
    const scope = sidebar(["a"]);
    document.getElementById("a")!.append(row("faces", "pop"));
    await flush();
    expect(on(document.getElementById("faces")!)[0].keyframes).toEqual(POP_IN);
    document.getElementById("faces")!.remove();
    await flush();
    const copy = scope.querySelector<HTMLElement>("[data-glide-ghost]")!;
    expect((on(copy)[0].keyframes as Keyframe[]).slice(-1)[0]).toMatchObject({ scale: String(SCALE.pop) });
  });

  it("under reduced motion nothing travels: a new row crossfades in a frame, a removed one goes at once", async () => {
    reduced = true;
    const scope = sidebar(["a", "b"]);
    scope.append(row("new"));
    document.getElementById("a")!.remove();
    await flush();
    expect(calls.some((c) => (c.keyframes as { transform?: string[] }).transform?.some((t) => t !== "translateY(0px)" && t !== "translateY(0)"))).toBe(false);
    expect(on(document.getElementById("new")!).map((c) => c.options.duration)).toEqual([REDUCED_MS]);
    expect(scope.querySelector<HTMLElement>("[data-glide-ghost]")?.style.visibility ?? "hidden").toBe("hidden");
  });
});
