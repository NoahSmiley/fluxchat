// Adversarial review (2026-12-06): a dm_link "request" is cast, not checked (src/stores/crypto.ts
// onLink). Any connection of the account, or the server, can send one; a non-string name reaches
// React as a child. FAILS while the dialog throws.
import { act } from "react";
import { describe, expect, it } from "vitest";
import { useCryptoStore, type LinkState } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { LinkDialog } from "../LinkDialog.js";

setupRender();

describe("review: linking request from a hostile connection", () => {
  it("renders a request whose name is not a string without throwing", async () => {
    const hostile = { role: "old", step: "checking", name: { toString: 1 }, platform: "macOS", code: null, error: null } as unknown as LinkState;
    let error: unknown = null;
    try {
      await act(async () => {
        useCryptoStore.setState({ link: hostile });
        render(<LinkDialog />);
      });
    } catch (e) {
      error = e;
    }
    expect(error && String(error)).toBeNull();
  });
});
