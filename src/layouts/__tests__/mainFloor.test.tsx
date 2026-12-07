import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, useState } from "react";
import { root, render, setupRender } from "@/test/render.js";
import { useMainFloor } from "../mainFloor.js";

setupRender();

type View = "chat" | "call" | "empty" | "thread";

/** The main view with one of its views in it, as MainLayout renders them. */
function Main({ view }: { view: View }) {
  const [main, setMain] = useState<HTMLElement | null>(null);
  useMainFloor(main);
  return (
    <main ref={setMain} className="main">
      {view === "chat" && <div className="chat-view"><div className="msg-pane" /><div className="composer" /></div>}
      {view === "call" && (
        <div className="voice-channel-view">
          <div className="call-body" />
          <div className="call-controls"><div className="call-controls-tray" /></div>
        </div>
      )}
      {view === "empty" && <div className="layout-empty" />}
      {view === "thread" && (
        <div className="chat-split">
          <div className="chat-view"><div className="msg-pane" /><div className="composer" /></div>
          <section className="chat-view thread-panel"><div className="msg-pane" /><div className="composer replying" /></section>
        </div>
      )}
    </main>
  );
}

/** Where things sit in an 800px-tall main view: the composer from 714, the call's tray from 730. */
const TOPS: Record<string, number> = { "composer": 714, "composer replying": 690, "call-controls-tray": 730 };
const floor = () => document.documentElement.style.getPropertyValue("--main-floor");

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const top = TOPS[this.className] ?? 0;
    return new DOMRect(0, top, 900, this.className === "main" ? 800 : 800 - top);
  });
});
afterEach(() => vi.restoreAllMocks());

describe("useMainFloor", () => {
  it("reports how far the open view's bottom bar reaches up, following the views", async () => {
    render(<Main view="chat" />);
    await act(async () => {});
    // The composer: toasts and the floating stream stay above Send.
    expect(floor()).toBe("86px");

    await act(async () => root.render(<Main view="call" />));
    // The call's controls: above Disconnect.
    expect(floor()).toBe("70px");

    await act(async () => root.render(<Main view="empty" />));
    // Nothing at the foot: back to the corner.
    expect(floor()).toBe("");
  });

  it("with a thread open beside the channel, stays above the taller of their composers", async () => {
    render(<Main view="chat" />);
    await act(async () => {});
    expect(floor()).toBe("86px");

    await act(async () => root.render(<Main view="thread" />));
    // The thread's composer, replying, reaches higher than the channel's.
    expect(floor()).toBe("110px");

    await act(async () => root.render(<Main view="chat" />));
    expect(floor()).toBe("86px");
  });

  it("lets go of the floor when the main view goes", async () => {
    render(<Main view="chat" />);
    await act(async () => {});
    expect(floor()).toBe("86px");
    act(() => root.unmount());
    expect(floor()).toBe("");
    render(<Main view="empty" />);
  });
});
