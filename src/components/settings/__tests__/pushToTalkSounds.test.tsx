import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { container, render, setupRender } from "@/test/render.js";
import { VoiceTab } from "../VoiceTab.js";

setupRender();

const voiceInitial = useVoiceStore.getState();

/** A switch by the label of its row. */
function toggle(label: string) {
  const row = [...container.querySelectorAll<HTMLElement>("label")].find((l) => l.textContent === label);
  const id = row?.getAttribute("for");
  return id ? document.getElementById(id) : null;
}
const isOn = (el: Element | null) => el?.getAttribute("aria-checked") === "true" || (el as HTMLInputElement | null)?.checked === true;

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
});

describe("the push-to-talk sounds in Settings", () => {
  it("sit with the other sounds, on by default, and each switch silences its own", async () => {
    const updateAudioSetting = vi.fn();
    useVoiceStore.setState({ updateAudioSetting });
    render(<VoiceTab />);
    await act(async () => {});

    const headings = [...container.querySelectorAll("h2, h3, [class*='section-label']")].map((h) => h.textContent);
    expect(headings.indexOf("Push to talk sounds")).toBe(headings.indexOf("Join and leave sounds") - 1);
    const on = toggle("Push to talk on");
    const off = toggle("Push to talk off");
    expect(isOn(on) && isOn(off)).toBe(true);

    act(() => (on as HTMLElement).click());
    act(() => (off as HTMLElement).click());
    expect(updateAudioSetting.mock.calls).toEqual([["pushToTalkOnSound", false], ["pushToTalkOffSound", false]]);
  });
});
