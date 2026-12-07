// A DM's rows (docs/E2EE.md, "Links and search"): the server can't read a DM, so a row shows its
// decrypted text and what this computer builds from it, never what the server adds to the message.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { DMMessage } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getLinkPreview: vi.fn(async () => null),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useDMStore } from "@/stores/dm/index.js";
import { DMChatView } from "@/components/chat/DMChatView.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: "alice", email: "alice@test.com", username: "alice" } });
});

describe("DMChatView", () => {
  it("shows a message's text and the players built from its links, not embeds, files or edits the server added", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    try {
      // What a server can make up around a message it can't read.
      const padded = {
        id: "m1", dmChannelId: "dm-ab", senderId: "bob", ciphertext: "c2VhbGVk", mlsEpoch: 1, createdAt: "2026-12-07T09:00:00Z",
        embeds: [{ url: "https://bank.example/login", kind: "link", title: "Your bank: sign in again" }],
        attachments: [{ id: "a1", filename: "invoice.png", contentType: "image/png", size: 10, width: 10, height: 10 }],
        editedAt: "2026-12-07T09:05:00Z",
      } as DMMessage;
      useDMStore.setState({
        showingDMs: true,
        dmChannels: [{ id: "dm-ab", otherUser: { id: "bob", username: "bob", image: null }, createdAt: "2026-01-01" }],
        activeDMChannelId: "dm-ab",
        dmMessages: [padded],
        dmHasMore: false,
        decrypted: { m1: "watch https://youtu.be/dQw4w9WgXcQ and https://docs.example/d/1xYz-notes" },
      });
      render(<DMChatView />);
      await act(async () => {});

      const row = container.querySelector<HTMLElement>('[data-message-id="m1"]')!;
      expect(row.querySelector(".msg-body")?.textContent).toContain("watch https://youtu.be/dQw4w9WgXcQ");
      expect([...row.querySelectorAll(".embed")].map((card) => card.getAttribute("aria-label"))).toEqual(["YouTube"]);
      expect(row.querySelector(".msg-attachments, .msg-edited")).toBeNull();
      expect(row.textContent).not.toContain("Your bank");
      expect(api.getLinkPreview).not.toHaveBeenCalled();
      expect(fetched.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("docs.example") || url.includes("youtu"))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
