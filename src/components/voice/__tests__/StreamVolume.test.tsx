import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import { render, root, setupRender } from "@/test/render.js";
import { StreamVolume } from "../StreamVolume.js";

setupRender();

function open() {
  const trigger = document.querySelector<HTMLButtonElement>("button[aria-label^='Stream']")!;
  act(() => trigger.click());
  return document.querySelector<HTMLInputElement>("input[type=range]")!;
}

describe("the watched stream's volume", () => {
  it("is the person volume's 0–200% slider, named for the stream", () => {
    const onVolume = vi.fn();
    render(<StreamVolume name="maya" volume={0.5} muted={false} onVolume={onVolume} onMuted={() => {}} />);
    const slider = open();
    expect(slider.getAttribute("aria-label")).toBe("Stream volume for maya");
    expect(slider.max).toBe("200");
    expect(slider.value).toBe("50");
    act(() => {
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(onVolume).toHaveBeenLastCalledWith(0.55);
  });

  it("mutes and unmutes, and moving the slider while muted unmutes it", () => {
    const onMuted = vi.fn();
    const onVolume = vi.fn();
    render(<StreamVolume name="maya" volume={1} muted={false} onVolume={onVolume} onMuted={onMuted} />);
    open();
    const mute = [...document.querySelectorAll("button")].find((b) => b.textContent === "Mute stream")!;
    act(() => mute.click());
    expect(onMuted).toHaveBeenLastCalledWith(true);
    act(() => root.render(<StreamVolume name="maya" volume={1} muted onVolume={onVolume} onMuted={onMuted} />));
    const unmute = [...document.querySelectorAll("button")].find((b) => b.textContent === "Unmute stream")!;
    expect(unmute.getAttribute("aria-pressed")).toBe("true");
    const slider = document.querySelector<HTMLInputElement>("input[type=range]")!;
    act(() => {
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(onVolume).toHaveBeenLastCalledWith(0.95);
    expect(onMuted).toHaveBeenLastCalledWith(false);
  });
});
