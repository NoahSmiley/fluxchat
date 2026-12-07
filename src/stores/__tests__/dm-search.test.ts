// Searching a DM (docs/E2EE.md, "Links and search"): the app asks the server for the newest
// messages without saying what it looks for, and matches the decrypted text here.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DMMessage } from "@/types/shared.js";

const texts: Record<string, string> = {
  m1: "Lunch on Friday?",
  m2: "The lawyer called back",
  m3: "LAWYER fees are due",
};

vi.mock("../../lib/ws.js", () => ({ gateway: { send: vi.fn(), on: vi.fn(), onConnect: vi.fn() } }));
vi.mock("../crypto.js", () => ({
  useCryptoStore: {
    getState: () => ({ mode: "ready", dmsOpened: vi.fn(), decryptDM: vi.fn(async (_dm: string, _other: string, m: DMMessage) => texts[m.id] ?? "") }),
    subscribe: vi.fn(),
  },
}));

import { useDMStore } from "@/stores/dm/store.js";

const message = (id: string): DMMessage => ({
  id, dmChannelId: "dm-ab", senderId: "bob", ciphertext: `sealed-${id}`, mlsEpoch: 1, createdAt: "2026-12-07T09:00:00Z",
});

afterEach(() => vi.unstubAllGlobals());

describe("searching a DM", () => {
  it("asks for the conversation's newest messages without the search words, and matches the decrypted text here", async () => {
    const asked: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      asked.push(new URL(String(input), "http://flux.test"));
      return new Response(JSON.stringify({ items: ["m1", "m2", "m3"].map(message) }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }));
    useDMStore.setState({
      activeDMChannelId: "dm-ab",
      dmChannels: [{ id: "dm-ab", otherUser: { id: "bob", username: "bob", image: null }, createdAt: "2026-01-01" }],
      decrypted: {},
    });

    await useDMStore.getState().searchDMMessages("lawyer");

    expect(asked.map((url) => [url.pathname, url.search])).toEqual([["/api/dms/dm-ab/messages/search", ""]]);
    const { dmSearchResults, dmSearchQuery, decrypted } = useDMStore.getState();
    expect(dmSearchQuery).toBe("lawyer");
    expect(dmSearchResults?.map((m) => m.id)).toEqual(["m2", "m3"]);
    expect(decrypted).toEqual({ m2: texts.m2, m3: texts.m3 });
  });
});
