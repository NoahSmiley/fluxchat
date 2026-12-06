import { describe, it, expect } from "vitest";
import { act, useRef } from "react";
import { container, render, setupRender } from "@/test/render.js";
import { useScrollMore } from "../useScrollMore.js";

setupRender();

function List({ axis }: { axis?: "x" | "y" }) {
  const ref = useRef<HTMLDivElement>(null);
  useScrollMore(ref, axis);
  return <div ref={ref} className="list" />;
}

/** jsdom lays nothing out: give the list the sizes a browser would measure. */
function measure(el: HTMLElement, sizes: Partial<Record<"scrollHeight" | "clientHeight" | "scrollTop" | "scrollWidth" | "clientWidth" | "scrollLeft", number>>) {
  for (const [key, value] of Object.entries(sizes)) Object.defineProperty(el, key, { value, configurable: true });
  act(() => {
    el.dispatchEvent(new Event("scroll"));
  });
}

const list = () => container.querySelector<HTMLElement>(".list")!;

describe("useScrollMore", () => {
  it("marks a list while some of it lies below the fold, and not once it is scrolled to the end", () => {
    render(<List />);
    expect(list().hasAttribute("data-more")).toBe(false);

    measure(list(), { scrollHeight: 900, clientHeight: 600, scrollTop: 0 });
    expect(list().hasAttribute("data-more")).toBe(true);

    measure(list(), { scrollTop: 300 });
    expect(list().hasAttribute("data-more")).toBe(false);
  });

  it("follows a horizontal list to its right end", () => {
    render(<List axis="x" />);
    measure(list(), { scrollWidth: 1200, clientWidth: 800, scrollLeft: 0, scrollHeight: 40, clientHeight: 40 });
    expect(list().hasAttribute("data-more")).toBe(true);

    measure(list(), { scrollLeft: 400 });
    expect(list().hasAttribute("data-more")).toBe(false);
  });

  it("notices content added to a list that already scrolls", async () => {
    render(<List />);
    Object.defineProperty(list(), "clientHeight", { value: 600, configurable: true });
    Object.defineProperty(list(), "scrollHeight", { value: 600, configurable: true });
    measure(list(), { scrollTop: 0 });
    expect(list().hasAttribute("data-more")).toBe(false);

    Object.defineProperty(list(), "scrollHeight", { value: 700, configurable: true });
    await act(async () => {
      list().appendChild(document.createElement("div"));
    });
    expect(list().hasAttribute("data-more")).toBe(true);
  });
});
