// A DM the server doesn't take (the computer isn't in the account's key backup on the server now:
// ws/handler/dm.rs answers with an `error` naming the message's id) is said in the conversation,
// not left as sent.
import { describe, expect, it, vi } from "vitest";
import type { WSServerEvent } from "@/types/shared.js";

vi.mock("../../lib/ws.js", () => ({ gateway: { send: vi.fn(), on: vi.fn(), onConnect: vi.fn() } }));
vi.mock("../crypto.js", () => ({
  useCryptoStore: { getState: () => ({ mode: "ready", dmsOpened: vi.fn(), encryptDM: vi.fn(async () => "v2:sealed") }), subscribe: vi.fn() },
}));
vi.mock("@/lib/crypto.js", async (original) => ({
  ...(await original<typeof import("@/lib/crypto.js")>()),
  messageHeader: (ciphertext: string) => (ciphertext === "v2:sealed" ? { id: "0b7f3c1e-2f4a-4c55-9e8a-6a0d3b1c2e4f" } : null),
}));

import { gateway } from "@/lib/ws.js";
import { useDMStore } from "@/stores/dm/store.js";
import "@/stores/dm/events.js";

const deliver = (event: WSServerEvent) => {
  for (const [handler] of vi.mocked(gateway.on).mock.calls) (handler as (e: WSServerEvent) => void)(event);
};

describe("a DM the server doesn't take", () => {
  it("is said in the conversation; an error about anything else isn't", async () => {
    useDMStore.setState({
      activeDMChannelId: "dm-ab",
      dmChannels: [{ id: "dm-ab", otherUser: { id: "bob", username: "bob", image: null }, createdAt: "2026-01-01" }],
      dmError: null,
    });
    await useDMStore.getState().sendDM("see you at 6");
    expect(vi.mocked(gateway.send)).toHaveBeenCalledWith(expect.objectContaining({ type: "send_dm", id: "0b7f3c1e-2f4a-4c55-9e8a-6a0d3b1c2e4f" }));
    deliver({ type: "error", message: "A channel refusal" });
    deliver({ type: "error", message: "Not sent: another message", nonce: "5d2a9c3e-8b1f-4e6a-a7c0-1f2e3d4c5b6a" });
    expect(useDMStore.getState().dmError).toBeNull();
    deliver({ type: "error", message: "Not sent: your key backup on the server doesn't have this computer in it.", nonce: "0b7f3c1e-2f4a-4c55-9e8a-6a0d3b1c2e4f" });
    expect(useDMStore.getState().dmError).toBe("Not sent: your key backup on the server doesn't have this computer in it.");
  });
});
