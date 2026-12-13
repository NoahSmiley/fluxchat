import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useMusicStore } from "@/stores/music/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { container, render, setupRender } from "@/test/render.js";
import { VoiceTab } from "../VoiceTab.js";

setupRender();

const voiceInitial = useVoiceStore.getState();
const musicInitial = useMusicStore.getState();

/** A row by its label: the row itself, and the control it names. */
function row(label: string) {
  const name = [...container.querySelectorAll<HTMLElement>("label")].find((l) => l.textContent === label);
  const id = name?.getAttribute("for");
  return { row: name?.closest(".settings-row") ?? null, control: id ? document.getElementById(id) : null };
}

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useMusicStore.setState(musicInitial, true);
});

describe("Settings for the call's sound and the room's music", () => {
  it("say the output volume is everything the call plays", async () => {
    render(<VoiceTab />);
    await act(async () => {});
    const volumes = [...container.querySelectorAll(".settings-row")].filter((r) => r.querySelector(".settings-row-label")?.textContent === "Volume");
    expect(volumes.map((r) => r.querySelector(".settings-row-desc")?.textContent ?? null)).toEqual([
      null,
      "Everything the call plays: voices, room music, sounds and streams",
    ]);
  });

  it("offer volume matching under Room music, on by default, beside Lossless", async () => {
    const setMatching = vi.fn();
    useMusicStore.setState({ setMatching });
    render(<VoiceTab />);
    await act(async () => {});
    const { row: matching, control } = row("Volume matching");
    expect(matching?.textContent).toContain("Plays every track at the same loudness, from the library or YouTube");
    expect(control?.getAttribute("aria-checked")).toBe("true");
    expect(row("Lossless").row?.nextElementSibling).toBe(matching);
    act(() => (control as HTMLElement).click());
    expect(setMatching).toHaveBeenCalledWith(false);
  });
});
