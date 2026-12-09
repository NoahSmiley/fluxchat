import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SoundboardSound } from "@/types/shared.js";

const { getSoundboardSounds, send, chat } = vi.hoisted(() => ({
  getSoundboardSounds: vi.fn(),
  send: vi.fn(),
  chat: { customEmojis: [] as never[], members: [] as { userId: string; username: string; nickname?: string }[] },
}));

vi.mock("@/lib/api/index.js", () => ({
  getSoundboardSounds,
  favoriteSoundboardSound: vi.fn(() => Promise.resolve()),
  unfavoriteSoundboardSound: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/lib/ws.js", () => ({ gateway: { send } }));
vi.mock("@/lib/emoji.js", () => ({ renderEmoji: (emoji: string) => emoji }));
vi.mock("@/stores/chat/index.js", () => ({
  useChatStore: (select: (s: typeof chat) => unknown) => select(chat),
}));
vi.mock("@/stores/auth.js", () => ({
  useAuthStore: (select: (s: { user: { username: string } }) => unknown) => select({ user: { username: "me" } }),
}));

import { SoundboardPanel } from "../SoundboardPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function sound(overrides: Partial<SoundboardSound>): SoundboardSound {
  return {
    id: "s1", serverId: "srv", name: "Airhorn", emoji: null, audioAttachmentId: "a1",
    audioFilename: "airhorn.wav", volume: 1, createdBy: "u1", creatorUsername: "me",
    createdAt: "", favorited: false, ...overrides,
  };
}

describe("SoundboardPanel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    chat.members = [];
  });

  it("renders grouped sounds after loading", async () => {
    getSoundboardSounds.mockResolvedValue([
      sound({ id: "a", name: "Mine" }),
      sound({ id: "b", name: "Theirs", creatorUsername: "bob", favorited: true }),
    ]);

    await act(async () => root.render(<SoundboardPanel serverId="srv" channelId="ch" />));

    const labels = [...container.querySelectorAll(".soundboard-group-label")].map((el) => el.textContent);
    expect(labels).toEqual(["Favorites", "Added by you", "Added by bob"]);
    // Only the fixed words are uppercased: the name keeps its case.
    expect(container.querySelector('[aria-label="Added by bob"] .type-as-typed')?.textContent).toBe("bob");
    expect(container.querySelector('[aria-label="Favorites"] .soundboard-btn-name')?.textContent).toBe("Theirs");
    expect(container.querySelectorAll(".soundboard-btn")).toHaveLength(3);
  });

  it("names who added a group as the server does: their nickname there", async () => {
    chat.members = [{ userId: "u2", username: "bob", nickname: "Bobby Tables" }];
    getSoundboardSounds.mockResolvedValue([
      sound({ id: "a", name: "Mine" }),
      sound({ id: "b", name: "Theirs", createdBy: "u2", creatorUsername: "bob" }),
    ]);

    await act(async () => root.render(<SoundboardPanel serverId="srv" channelId="ch" />));

    const labels = [...container.querySelectorAll(".soundboard-group-label")].map((el) => el.textContent);
    expect(labels).toEqual(["Added by you", "Added by Bobby Tables"]);
  });

  it("plays a sound for the channel on click", async () => {
    getSoundboardSounds.mockResolvedValue([sound({ id: "a" })]);
    await act(async () => root.render(<SoundboardPanel serverId="srv" channelId="ch" />));

    act(() => container.querySelector<HTMLButtonElement>(".soundboard-btn")!.click());

    expect(send).toHaveBeenCalledWith({ type: "play_sound", channelId: "ch", soundId: "a" });
  });
});
