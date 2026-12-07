// A forward in a DM is text (forwardText.ts) that the DM view shows as the forward's frame, as the
// sender's word, and offers to forward again.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import type { DMMessage } from "@/types/shared.js";

vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import { useAuthStore } from "@/stores/auth.js";
import { useDMStore } from "@/stores/dm/index.js";
import { DMChatView } from "@/components/chat/DMChatView.js";
import { forwardText } from "@/components/chat/forward/forwardText.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const fromNoah: DMMessage = { id: "d9", dmChannelId: "dm-noah", senderId: "u1", ciphertext: "v2:...", mlsEpoch: 1, createdAt: "2026-12-07T10:00:00.000Z" };
const unreadable: DMMessage = { ...fromNoah, id: "d10", createdAt: "2026-12-07T10:01:00.000Z" };

beforeEach(() => {
  useAuthStore.setState({ user: { id: "u2", email: "tim@test.com", username: "tim" } });
  useDMStore.setState({
    showingDMs: true, activeDMChannelId: "dm-noah", dmMessages: [fromNoah, unreadable], dmHasMore: false,
    dmChannels: [{ id: "dm-noah", otherUser: { id: "u1", username: "noah", image: null }, createdAt: "" }],
    decrypted: {
      d9: forwardText({ authorName: "jordan", place: "general", createdAt: "2026-12-06T17:41:00.000Z", content: "two `streams` pinned" }),
      d10: "[encrypted message - decryption failed]",
    },
  });
});

const menuOf = async (id: string) => {
  const row = container.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
  await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
  const labels = [...document.querySelectorAll("[role=menuitem]")].map((el) => el.textContent);
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  return labels;
};

describe("a DM that is a forward", () => {
  it("shows as the frame, as the sender's word, going nowhere", async () => {
    render(<DMChatView />);
    await act(async () => {});

    const frame = container.querySelector('[data-message-id="d9"] .msg-forward')!;
    expect(frame.querySelector(".msg-forward-label")!.textContent).toBe("Forwarded");
    // The original's text through the renderer, not the quote it travels as.
    expect(frame.querySelector(".msg-body .msg-code")!.textContent).toBe("streams");
    expect(frame.querySelector(".msg-body")!.textContent).not.toContain("Forwarded from");
    const source = frame.querySelector(".msg-forward-source")!;
    expect(source.tagName).toBe("SPAN");
    expect(source.textContent).toMatch(/^jordan in general · .+ · according to noah$/);
  });

  it("can be forwarded on; a message no key opens can't", async () => {
    render(<DMChatView />);
    await act(async () => {});
    expect(await menuOf("d9")).toContain("Forward");
    expect(await menuOf("d10")).not.toContain("Forward");
  });
});
