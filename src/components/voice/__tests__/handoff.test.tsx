import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { readFileSync } from "fs";
import { resolve } from "path";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn(), status: () => "open", onStatus: vi.fn(() => () => {}) } }));

import type { Channel } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { glide, GLIDE_MS, HANDOFF, MOVE_EASING } from "@/lib/glide.js";
import { container, render, setupRender } from "@/test/render.js";
import { VoiceStatusBar } from "../VoiceStatusBar.js";
import { VoiceControlsBar } from "../VoiceControlsBar.js";

/**
 * Opening your room hands the call's controls over from the sidebar's voice panel to the call
 * view's tray, and looking elsewhere hands them back: the panel's glide and the tray's rise run on
 * one duration and curve (HANDOFF), started in the same commit. jsdom has no layout and no Web
 * Animations: boxes come from the class names below, and animate() records what it was asked.
 */

setupRender();

interface Call { el: HTMLElement; keyframes: Record<string, (string | number)[]>; options: KeyframeAnimationOptions; tick: number }
let calls: Call[] = [];
/** Which synchronous stretch of work an animation was made in: one per act(). */
let tick = 0;
let stop: () => void = () => {};

/** An 800px-tall window: the main view's foot at 800, the call's controls resting 70px above it. */
function rectOf(el: Element): DOMRect {
  if (el.matches(".app-main, .app-sidebar")) return new DOMRect(0, 0, 900, 800);
  if (el.matches(".call-controls")) return new DOMRect(0, 730, 900, 70);
  if (el.matches("[data-glide='panel']")) return new DOMRect(0, 747, 248, 53);
  return new DOMRect(0, 0, 0, 0);
}

const room = { id: "vc", serverId: "srv", name: "Lounge", type: "voice", bitrate: null, isRoom: true } as Channel;
const general = { id: "general", serverId: "srv", name: "general", type: "text", bitrate: null } as Channel;

/** The window's sidebar (Glide on it, as MainLayout installs it) and main view. */
function Layout() {
  const viewing = useChatStore((s) => s.activeChannelId);
  return (
    <div className="app-layout">
      <aside className="app-sidebar" ref={(el) => { if (el) stop = glide(el); }}>
        <div className="sidebar-scroll" data-glide-scope="" />
        <VoiceStatusBar />
      </aside>
      <main className="app-main">{viewing === "vc" ? <VoiceControlsBar /> : <div className="composer" />}</main>
    </div>
  );
}

const open = (channelId: string) => act(async () => {
  tick++;
  useChatStore.setState({ activeChannelId: channelId });
});
const ofEl = (selector: string) => calls.filter((c) => c.el.matches(selector));
let reduced = false;

beforeEach(() => {
  calls = [];
  reduced = false;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return rectOf(this);
  });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduced && query.includes("reduce") }));
  Element.prototype.getAnimations = () => [];
  Element.prototype.animate = function (this: HTMLElement, keyframes: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
    calls.push({ el: this, keyframes: keyframes as Call["keyframes"], options: options as KeyframeAnimationOptions, tick });
    return { id: "", onfinish: null, cancel() {}, finish() {} } as unknown as Animation;
  };
  useDMStore.setState({ showingDMs: false });
  useAuthStore.setState({ user: { id: "me", username: "me" } as never });
  useChatStore.setState({ channels: [room, general], activeServerId: "srv", activeChannelId: "general", members: [] });
  useVoiceStore.setState({
    connectedChannelId: "vc",
    participants: [{ userId: "me", username: "me", isMuted: false, isDeafened: false }],
  });
});

afterEach(() => {
  stop();
  vi.unstubAllGlobals();
  // @ts-expect-error jsdom has none; the tests put them there
  delete Element.prototype.animate;
  // @ts-expect-error as above
  delete Element.prototype.getAnimations;
});

describe("the handoff between the voice panel and the call's controls", () => {
  it("opening your room sinks the panel as the tray rises, on one timing, started together", async () => {
    render(<Layout />);
    await act(async () => {});
    expect(container.querySelector(".voice-panel")).not.toBeNull();
    calls = [];

    await open("vc");
    const [rise] = ofEl(".call-controls");
    expect(rise.keyframes.transform).toEqual(["translateY(70px)", "translateY(0)"]);
    expect(rise.options).toMatchObject(HANDOFF);
    const [sink] = ofEl("[data-glide='panel']");
    expect(sink.keyframes.transform?.[sink.keyframes.transform.length - 1]).toMatch(/^translateY\(/);
    expect(sink.options).toMatchObject(HANDOFF);
    // In the same stretch of work, so both start on the same frame.
    expect(sink.tick).toBe(rise.tick);
    // Nothing in that change moves on any other timing.
    expect(calls.filter((c) => c.keyframes.transform).every((c) => c.options.duration === HANDOFF.duration && c.options.easing === HANDOFF.easing)).toBe(true);
  });

  it("looking elsewhere brings the panel up from the sidebar's edge on the same timing", async () => {
    useChatStore.setState({ activeChannelId: "vc" });
    render(<Layout />);
    await act(async () => {});
    expect(container.querySelector(".voice-panel")).toBeNull();
    calls = [];

    await open("general");
    const [arrive] = ofEl("[data-glide='panel']");
    expect(arrive.keyframes.transform).toEqual(["translateY(53px)", "translateY(0)"]);
    expect(arrive.options).toMatchObject(HANDOFF);
    expect(container.querySelector(".call-controls")).toBeNull();
  });

  it("under reduced motion nothing travels: the tray fades in quickly", async () => {
    reduced = true;
    render(<Layout />);
    await act(async () => {});
    calls = [];
    await open("vc");
    expect(ofEl(".call-controls")).toEqual([expect.objectContaining({ keyframes: { opacity: [0, 1] } })]);
    expect(ofEl(".call-controls")[0].options.duration).toBeLessThanOrEqual(90);
    expect(calls.some((c) => c.keyframes.transform && c.keyframes.transform[0] !== c.keyframes.transform[c.keyframes.transform.length - 1])).toBe(false);
  });

  it("is the stylesheet's --handoff too, which the toasts move on, on the compositor", () => {
    const css = (name: string) => readFileSync(resolve(__dirname, `../../../styles/${name}`), "utf8");
    expect(css("base.css")).toContain(`--dur-handoff: ${HANDOFF.duration}ms;`);
    expect(css("base.css")).toContain(`--ease-handoff: ${HANDOFF.easing};`);
    const toasts = css("layout-toasts.css");
    expect(toasts).toContain("transition: transform var(--dur-handoff) var(--ease-handoff);");
    expect(toasts).not.toMatch(/transition:[^;]*\b(bottom|top|height)\b/);
  });

  it("keeps Glide's own timing for the sidebar's other comings and goings", async () => {
    render(<Layout />);
    await act(async () => {});
    calls = [];
    const scope = container.querySelector(".sidebar-scroll")!;
    await act(async () => {
      const row = document.createElement("div");
      row.dataset.glide = "";
      scope.append(row);
    });
    const moves = calls.filter((c) => c.keyframes.transform);
    expect(moves.length).toBeGreaterThan(0);
    expect(moves.every((c) => c.options.duration === GLIDE_MS && c.options.easing === MOVE_EASING)).toBe(true);
  });
});
