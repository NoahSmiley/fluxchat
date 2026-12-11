import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { MemberWithUser } from "@/types/shared.js";

vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import { useVoiceStore } from "@/stores/voice/index.js";
import { container, render, root, setupRender } from "@/test/render.js";
import { MOTION_ID, TabMotion } from "../callMotion.js";
import { VoiceStage, type CallParticipant } from "../VoiceStage.js";

setupRender();

/**
 * jsdom lays nothing out and runs no animations, so here the page has a layout of its own (each
 * face in its row, by its size; the stream across the top; the strip under it) and every animation
 * started is recorded, as the browser would run it.
 */
interface Recorded { el: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions; anim: FakeAnimation }
class FakeAnimation {
  id = "";
  cancelled = false;
  onfinish: (() => void) | null = null;
  oncancel: (() => void) | null = null;
  finished = Promise.resolve(this);
  cancel() {
    this.cancelled = true;
    this.oncancel?.();
  }
  finish() {
    this.onfinish?.();
  }
}
let played: Recorded[] = [];
const running = new WeakMap<Element, FakeAnimation[]>();

const box = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;

function layout(this: HTMLElement): DOMRect {
  const cell = this.closest<HTMLElement>(".call-stage-cell");
  if (cell) {
    const strip = !!cell.closest(".call-stage-strip");
    const cells = [...(cell.parentElement?.children ?? [])].filter((c) => c.classList.contains("call-stage-cell"));
    const i = cells.indexOf(cell);
    const size = parseFloat(cell.querySelector<HTMLElement>(".ui-avatar")?.style.getPropertyValue("--avatar-size") ?? "0");
    const column = strip ? 72 : Math.max(size, 88);
    const left = 500 + (i - (cells.length - 1) / 2) * (column + 24);
    const top = strip ? 600 : 300;
    return this.classList.contains("ui-avatar") ? box(left + (column - size) / 2, top, size, size) : box(left, top, column, size + 26);
  }
  if (this.classList.contains("call-stage-stream")) return box(16, 16, 960, 560);
  return box(0, 0, 1000, 800);
}

const members = ["me", "bob", "cat", "dan", "eve", "fay"].map((id) => ({ userId: id, serverId: "s1", role: "member", joinedAt: "", username: id, image: null }) as unknown as MemberWithUser);
const people = (n: number): CallParticipant[] => members.slice(0, n).map((m) => ({ userId: m.userId, username: m.username!, isMuted: false, isDeafened: false }));
const stage = (n: number, stream?: string) => (
  <VoiceStage
    participants={people(n)}
    members={members}
    screenSharerIds={new Set(stream ? [stream] : [])}
    onWatch={() => {}}
    stream={stream ? { participantId: stream, identity: stream, username: stream } : undefined}
  />
);
/** Renders the change, and lets the motion start (it waits for the stage to settle). */
async function change(node: React.ReactNode) {
  await act(async () => root.render(node));
  await act(async () => {});
}
const cellOf = (userId: string) => container.querySelector<HTMLElement>(`.call-stage-cell[data-motion-key="${userId}"]:not([data-motion-ghost])`)!;
const on = (el: Element | null) => played.filter((p) => p.el === el);
const first = (el: Element | null) => String(on(el)[0]?.keyframes[0]?.transform ?? "");
const last = (el: Element | null) => {
  const frames = on(el)[0]?.keyframes ?? [];
  return frames[frames.length - 1] ?? {};
};

beforeEach(() => {
  played = [];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(layout);
  Object.assign(Element.prototype, {
    animate(this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      const anim = new FakeAnimation();
      played.push({ el: this, keyframes, options, anim });
      running.set(this, [...(running.get(this) ?? []), anim]);
      return anim;
    },
    getAnimations(this: Element) {
      return (running.get(this) ?? []).filter((a) => !a.cancelled);
    },
  });
  useVoiceStore.setState({ localIdentity: "me", participantVolumes: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).animate;
  delete (Element.prototype as Partial<Element>).getAnimations;
});

describe("the stage's motion", () => {
  it("lands as it is when the stage opens", async () => {
    render(stage(3));
    await act(async () => {});
    expect(played).toHaveLength(0);
  });

  it("slides and scales someone joining in at their place, while the others slide over", async () => {
    render(stage(3));
    await change(stage(4));
    // dan rises 12px into his place from 0.6 of his size, opacity riding along.
    expect(first(cellOf("dan"))).toBe("translate(0px, 12px) scale(0.6)");
    expect(on(cellOf("dan"))[0].keyframes[0].opacity).toBe(0);
    expect(on(cellOf("dan"))[0].options.duration).toBe(200);
    // The others were 60px further right (half a column and its gap): they slide over from there.
    for (const id of ["me", "bob", "cat"]) {
      expect(first(cellOf(id))).toBe("translate(60px, 0px) scale(1)");
      expect(on(cellOf(id))[0].anim.id).toBe(MOTION_ID);
    }
  });

  it("slides someone leaving out where they were, while the rest close the gap, and lets the copy go after", async () => {
    render(stage(4));
    await change(stage(3));
    const ghost = container.querySelector<HTMLElement>('[data-motion-ghost][data-motion-key="dan"]')!;
    expect(ghost).not.toBeNull();
    expect(ghost.inert).toBe(true);
    expect(last(ghost)).toMatchObject({ transform: "translate(0px, 12px) scale(0.6)", opacity: 0 });
    expect(on(ghost)[0].options.duration).toBe(140);
    expect(first(cellOf("me"))).toBe("translate(-60px, 0px) scale(1)");
    act(() => on(ghost)[0].anim.finish());
    expect(container.querySelector("[data-motion-ghost]")).toBeNull();
  });

  it("resizes the faces smoothly when the headcount changes their size", async () => {
    render(stage(4));
    await change(stage(5));
    // 96px faces become 80px: each grows back from where and how large it showed.
    expect(first(cellOf("me"))).toMatch(/scale\(1\.2\)$/);
  });

  it("moves the faces down into the strip as a stream slides in from above, and back as it goes", async () => {
    render(stage(4));
    await change(stage(4, "bob"));
    const stream = container.querySelector<HTMLElement>('.call-stage-stream[data-motion="stream"]')!;
    expect(first(stream)).toBe("translate(0px, -24px) scale(0.98)");
    // From the 96px faces on the stage to the 40px ones in the strip, their middles from 348px down to 620px.
    expect(first(cellOf("me"))).toMatch(/^translate\(-?\d+(\.\d+)?px, -272px\) scale\(2\.4\)$/);

    played = [];
    await change(stage(4));
    const leaving = container.querySelector<HTMLElement>('[data-motion-ghost][data-motion-key="stream"]')!;
    expect(last(leaving)).toMatchObject({ transform: "translate(0px, -24px) scale(0.98)", opacity: 0 });
    expect(first(cellOf("me"))).toMatch(/px, 272px\) scale\(0\.41/);
  });

  it("doesn't travel under reduced motion: the change lands at once", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), addEventListener() {}, removeEventListener() {} }));
    render(stage(3));
    await change(stage(4));
    await change(stage(4, "bob"));
    expect(played).toHaveLength(0);
    expect(container.querySelector("[data-motion-ghost]")).toBeNull();
  });
});

describe("the tabs' motion", () => {
  const tabs = (tab: string) => (
    <TabMotion tab={tab}>
      <div key={tab} className="call-panel">{tab}</div>
    </TabMotion>
  );
  const panel = () => container.querySelector<HTMLElement>(".call-panel:not([data-motion-ghost])")!;
  const ghost = () => container.querySelector<HTMLElement>(".call-panel[data-motion-ghost]");

  it("slides a tab to the right in from the right, as the last one slides out to the left", async () => {
    render(tabs("voice"));
    await change(tabs("music"));
    expect(panel().textContent).toBe("music");
    expect(first(panel())).toBe("translateX(32px)");
    expect(ghost()?.textContent).toBe("voice");
    expect(last(ghost())).toMatchObject({ transform: "translateX(-32px)", opacity: 0 });
  });

  it("slides a tab to the left in from the left", async () => {
    render(tabs("sounds"));
    await change(tabs("streams"));
    expect(first(panel())).toBe("translateX(-32px)");
    expect(last(ghost())).toMatchObject({ transform: "translateX(32px)" });
    act(() => on(ghost())[0].anim.finish());
    expect(ghost()).toBeNull();
  });
});
