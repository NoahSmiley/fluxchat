// Third adversarial review of the DM keys (2026-12-07, ae8afdd). docs/E2EE.md says DMs are protected
// from the server ("what DMs say"). A DM's row (DMChatView -> MessageRow) passes the links in the
// decrypted text to MessageEmbeds with no server embeds (the server can't unfurl ciphertext), so each
// link is asked for at the server. This test FAILS while that happens.
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { MessageEmbeds } from "../MessageEmbeds.js";
import { render, setupRender } from "@/test/render.js";

setupRender();

describe("review 3: links in a DM", () => {
  it("R3-7. are not sent to the Flux server to be previewed", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
    }));
    try {
      // A link Alice sent Bob in an end-to-end encrypted DM, as Bob's app renders it.
      const secretLink = "https://docs.example/d/1xYz-our-lawyer-notes?usp=sharing";
      render(<MessageEmbeds links={[secretLink]} />);
      await act(async () => {});
      const toServer = fetched.filter((url) => url.includes(encodeURIComponent(secretLink)));
      expect(toServer).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
