/**
 * Mounting for component tests: render() puts a node into a fresh container under act();
 * setupRender(), called once at the top of a test file, unmounts and removes it after each test.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll } from "vitest";

export let root: Root;
export let container: HTMLDivElement;

export function setupRender() {
  beforeAll(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });
}

export function render(node: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(node));
}
