import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SoundboardSound } from "@/types/shared.js";

const { getSoundboardSounds, deleteSoundboardSound } = vi.hoisted(() => ({
  getSoundboardSounds: vi.fn(),
  deleteSoundboardSound: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/lib/api/index.js", () => ({ getSoundboardSounds, deleteSoundboardSound }));
vi.mock("@/lib/emoji.js", () => ({ renderEmoji: (emoji: string) => emoji }));
vi.mock("@/stores/chat/index.js", () => ({
  useChatStore: (select: (s: { customEmojis: never[] }) => unknown) => select({ customEmojis: [] }),
}));

import { SoundboardTab } from "../SoundboardTab.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function sound(id: string, name: string): SoundboardSound {
  return {
    id, serverId: "srv", name, emoji: null, audioAttachmentId: `a-${id}`, audioFilename: `${id}.wav`,
    volume: 0.8, createdBy: "u1", creatorUsername: "me", createdAt: "", favorited: false,
  };
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent === label)!;
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes(label))!;
const names = () => [...document.querySelectorAll(".soundboard-list-name")].map((el) => el.textContent);

describe("SoundboardTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("lists the sounds by name, and deletes one only after confirming", async () => {
    getSoundboardSounds.mockResolvedValue([sound("b", "Drumroll"), sound("a", "Airhorn")]);
    await act(async () => root.render(<SoundboardTab serverId="srv" />));
    expect(names()).toEqual(["Airhorn", "Drumroll"]);
    expect(document.querySelector(".soundboard-list-vol")?.textContent).toBe("80%");

    act(() => button("More for Airhorn").click());
    act(() => menuItem("Delete").click());
    expect(deleteSoundboardSound).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Airhorn will be removed");

    await act(async () => button("Delete sound").click());
    expect(deleteSoundboardSound).toHaveBeenCalledWith("srv", "a");
    expect(names()).toEqual(["Drumroll"]);
  });

  it("opens the add form from the header and goes back", async () => {
    getSoundboardSounds.mockResolvedValue([]);
    await act(async () => root.render(<SoundboardTab serverId="srv" />));
    expect(document.body.textContent).toContain("No sounds yet.");

    act(() => button("Add sound").click());
    expect(document.querySelector(".sb-form-title")?.textContent).toBe("Add sound");
    expect(button("Save sound").disabled).toBe(true);
    act(() => button("Back to sounds").click());
    expect(document.querySelector(".sb-form")).toBeNull();
  });
});
