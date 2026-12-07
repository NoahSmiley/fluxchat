// A DM is shown once, whatever the server repeats (docs/E2EE.md, "Messages"): a v2 message names
// its id, so the server can show it again only under that id, and the app keeps one.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DMMessage } from "@/types/shared.js";

vi.mock("../../lib/ws.js", () => ({ gateway: { send: vi.fn(), on: vi.fn(), onConnect: vi.fn() } }));
vi.mock("../crypto.js", () => ({
  useCryptoStore: { getState: () => ({ mode: "ready", dmsOpened: vi.fn(), decryptDM: vi.fn(async () => "text") }), subscribe: vi.fn() },
}));

import { newMessages, useDMStore } from "@/stores/dm/store.js";

const message = (id: string, ciphertext = `sealed-${id}`): DMMessage => ({
  id, dmChannelId: "dm-ab", senderId: "bob", ciphertext, mlsEpoch: 1, createdAt: "2026-12-07T09:00:00Z",
});

afterEach(() => vi.unstubAllGlobals());

describe("a DM's messages", () => {
  it("keep one of each id: neither one already here nor one the same page repeats is taken again", () => {
    const have = [message("m1"), message("m2")];
    expect(newMessages(have, [message("m0"), message("m2", "the server's copy"), message("m3"), message("m3")]).map((m) => m.id))
      .toEqual(["m0", "m3"]);
  });

  it("aren't shown twice when an older page repeats one", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ items: [message("m1"), message("m2", "the server's copy")], hasMore: false, cursor: null }),
      { status: 200, headers: { "content-type": "application/json" } },
    )));
    useDMStore.setState({
      activeDMChannelId: "dm-ab",
      dmChannels: [{ id: "dm-ab", otherUser: { id: "bob", username: "bob", image: null }, createdAt: "2026-01-01" }],
      dmMessages: [message("m2"), message("m3")],
      dmHasMore: true,
      dmCursor: "c1",
      loadingDMMessages: false,
    });
    await useDMStore.getState().loadMoreDMMessages();
    const shown = useDMStore.getState().dmMessages;
    expect(shown.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(shown.find((m) => m.id === "m2")?.ciphertext).toBe("sealed-m2");
  });
});
