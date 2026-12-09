import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import { container, render, setupRender } from "@/test/render.js";
import { nudgeVolume, PersonVolume } from "../PersonVolume.js";

setupRender();

describe("someone's volume", () => {
  // It used to move 5% at a time everywhere, too coarse where a voice is quiet.
  it("moves a point at a time at the quiet end, then 5 at a time", () => {
    render(<PersonVolume username="Bob" volume={1} onChange={() => {}} />);
    expect(nudgeVolume(10, false)).toBe(9);
    expect(nudgeVolume(1, false)).toBe(0);
    expect(nudgeVolume(0, false)).toBe(0);
    expect(nudgeVolume(19, true)).toBe(20);
    expect(nudgeVolume(20, true)).toBe(25);
    expect(nudgeVolume(20, false)).toBe(19);
    expect(nudgeVolume(21, false)).toBe(20);
    expect(nudgeVolume(23, true)).toBe(25);
    expect(nudgeVolume(100, false)).toBe(95);
    expect(nudgeVolume(198, true)).toBe(200);
    expect(nudgeVolume(200, true)).toBe(200);
  });

  it("drags and steps by the point, and the arrows follow the curve", () => {
    const onChange = vi.fn();
    render(<PersonVolume username="Bob" volume={0.1} onChange={onChange} />);
    const input = container.querySelector<HTMLInputElement>("input[type=range]")!;
    expect(input.step).toBe("1");
    expect(input.value).toBe("10");
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith(0.09);
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith(0.11);
  });
});
