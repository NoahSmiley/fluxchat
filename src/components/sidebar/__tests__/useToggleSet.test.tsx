import { describe, it, expect } from "vitest";
import { act } from "react";
import { render, setupRender } from "@/test/render.js";
import { useToggleSet } from "../useToggleSet.js";

setupRender();

let toggle: (id: string) => void;
let ids: Set<string>;
function Probe() {
  [ids, toggle] = useToggleSet("flux-collapsed-categories");
  return null;
}

describe("useToggleSet", () => {
  it("keeps the set in localStorage across mounts, and starts empty from a corrupted value", () => {
    localStorage.setItem("flux-collapsed-categories", "not valid json{{{");
    render(<Probe />);
    expect([...ids]).toEqual([]);
    act(() => { toggle("cat1"); toggle("cat2"); toggle("cat1"); });
    expect(localStorage.getItem("flux-collapsed-categories")).toBe('["cat2"]');
    render(<Probe />);
    expect([...ids]).toEqual(["cat2"]);
  });
});
