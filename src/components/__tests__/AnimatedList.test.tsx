import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AnimatedList } from "@/components/AnimatedList.js";

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const list = (keys: string[]) => (
  <AnimatedList
    items={keys.map((key) => ({ key }))}
    duration={200}
    renderItem={(item, state) => <span key={item.key} data-state={state}>{item.key}</span>}
  />
);

function render(keys: string[]) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(list(keys)));
}

const rerender = (keys: string[]) => act(() => root.render(list(keys)));
const shown = () => [...container.querySelectorAll("span")].map((s) => `${s.textContent}:${s.dataset.state}`);

describe("AnimatedList", () => {
  it("renders the first items without an enter state", () => {
    render(["a", "b", "c"]);
    expect(shown()).toEqual(["a:idle", "b:idle", "c:idle"]);
  });

  it("keeps a removed item where it was while it exits, then drops it", () => {
    vi.useFakeTimers();
    render(["a", "b", "c"]);
    rerender(["a", "c"]);
    expect(shown()).toEqual(["a:idle", "b:exiting", "c:idle"]);
    act(() => vi.advanceTimersByTime(200));
    expect(shown()).toEqual(["a:idle", "c:idle"]);
  });

  it("puts a new item at its place in the list, not at the end", () => {
    vi.useFakeTimers();
    render(["a", "c"]);
    rerender(["a", "b", "c"]);
    expect(shown()).toEqual(["a:idle", "b:entering", "c:idle"]);
    act(() => vi.advanceTimersByTime(200));
    expect(shown()).toEqual(["a:idle", "b:idle", "c:idle"]);
    rerender(["a", "b", "c", "d"]);
    expect(shown()).toEqual(["a:idle", "b:idle", "c:idle", "d:entering"]);
  });

  it("keeps an item that comes back before its exit finished", () => {
    vi.useFakeTimers();
    render(["a", "b"]);
    rerender(["a"]);
    rerender(["a", "b"]);
    act(() => vi.advanceTimersByTime(400));
    expect(shown().map((s) => s.split(":")[0])).toEqual(["a", "b"]);
  });

  it("follows a reorder", () => {
    render(["a", "b", "c"]);
    rerender(["c", "a", "b"]);
    expect(shown().map((s) => s.split(":")[0])).toEqual(["c", "a", "b"]);
  });
});
