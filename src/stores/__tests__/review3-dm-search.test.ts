// Third adversarial review of the DM keys (2026-12-07, ae8afdd), with review3-dm-links.test.tsx:
// what a person searches for in an end-to-end encrypted DM goes to the server as it is typed. The
// server can't search ciphertext (it returns the newest messages, and the app matches them), so the
// query buys nothing there. This test FAILS while the query is sent.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ws.js", () => ({ gateway: { send: vi.fn(), on: vi.fn(), onConnect: vi.fn() } }));
vi.mock("../crypto.js", () => ({
  useCryptoStore: { getState: () => ({ mode: "ready", dmsOpened: vi.fn(), decryptDM: vi.fn(async () => "") }), subscribe: vi.fn() },
}));

import { useDMStore } from "@/stores/dm/store.js";

describe("review 3: searching a DM", () => {
  it("R3-7b. doesn't send the search words to the Flux server", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    try {
      useDMStore.setState({
        activeDMChannelId: "dm-ab",
        dmChannels: [{ id: "dm-ab", otherUser: { id: "bob", username: "bob", image: null }, createdAt: "2026-01-01" }],
      });
      await useDMStore.getState().searchDMMessages("divorce lawyer");
      expect(fetched.filter((url) => url.includes("divorce"))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
