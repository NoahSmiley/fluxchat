// A sticker travels as its token (lib/stickers.ts): only a message that is exactly the token, after
// a reply quote, is one; snippets, reply quotes and notifications name it.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Sticker } from "@/types/shared.js";

const plugin = vi.hoisted(() => ({ isPermissionGranted: vi.fn(async () => true), sendNotification: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => plugin);

import { stickerIdOf, stickerLabel, stickerToken } from "@/lib/stickers.js";
import { showDesktopNotification } from "@/lib/notifications.js";
import { useStickerStore } from "@/stores/stickers.js";
import { composeReply, renderMessage, snippetOf } from "@/components/chat/renderMessage.js";

const sticker = (id: string, name: string): Sticker => ({
  id, serverId: "srv", name, attachmentId: `att-${id}`, filename: `${name}.png`, contentType: "image/png",
  width: 320, height: 320, uploaderId: "u1", uploaderUsername: "noah", uploaderImage: null, createdAt: "2026-12-07T10:00:00Z",
});
const ctx = { customEmojis: [], apiBase: "/api", memberNames: new Set(["noah", "tim"]) };

beforeEach(() => {
  useStickerStore.setState({ sets: { srv: [sticker("aaaa-1", "wave"), sticker("bbbb-2", "party parrot"), sticker("cccc-3", "cat")] } });
});

describe("the sticker token", () => {
  it("is a sticker only when it is the whole message, after a reply quote", () => {
    expect(stickerToken("aaaa-1")).toBe("<sticker:aaaa-1>");
    expect(renderMessage("<sticker:aaaa-1>", ctx).sticker).toBe("aaaa-1");
    expect(renderMessage("> @tim: hi\n<sticker:aaaa-1>", ctx).sticker).toBe("aaaa-1");
    for (const text of ["look <sticker:aaaa-1>", "<sticker:aaaa-1> !", " <sticker:aaaa-1>", "<sticker:aaaa-1>\n", "`<sticker:aaaa-1>`", "<sticker:a/b>", "hello\n<sticker:aaaa-1>"]) {
      expect(renderMessage(text, ctx).sticker, text).toBeNull();
    }
    expect(stickerIdOf("<sticker:>")).toBeNull();
  });

  it("reads as Sticker: name in snippets, reply quotes and notifications", async () => {
    expect(snippetOf("<sticker:aaaa-1>")).toBe("Sticker: wave");
    expect(snippetOf("> @tim: hi\n<sticker:bbbb-2>")).toBe("Sticker: party parrot");
    // No longer in the set.
    expect(snippetOf("<sticker:gone-9>")).toBe("Sticker");
    expect(stickerLabel("just text")).toBeNull();
    expect(composeReply("tim", "<sticker:cccc-3>", "nice", false, ctx.memberNames)).toBe("> tim: Sticker: cat\nnice");

    showDesktopNotification("tim", "> @noah: hi\n<sticker:aaaa-1>");
    await vi.waitFor(() => expect(plugin.sendNotification).toHaveBeenCalledWith({ title: "tim", body: "Sticker: wave" }));
  });
});
