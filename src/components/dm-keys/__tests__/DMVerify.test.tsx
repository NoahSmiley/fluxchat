import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DMChannel } from "@/types/shared.js";
import type { DMKeyMode } from "@/lib/dm-keys/account.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { DMVerify } from "../DMVerify.js";

setupRender();

const dm: DMChannel = { id: "dm-1", otherUser: { id: "u-maya", username: "maya", image: null }, createdAt: "" };
const initial = useCryptoStore.getState();
const verify = () => document.querySelector<HTMLButtonElement>('button[aria-label="Verify encryption with maya"]');

beforeEach(() => {
  useCryptoStore.setState(initial, true);
  useCryptoStore.setState({
    safetyCodeFor: async () => ({ code: "36241 29770 31650 93957 75827 55670", keyId: "k1", verified: false }),
    acknowledge: vi.fn(async () => true),
  });
});

describe("Verify in a conversation's header", () => {
  it("shows the safety code at any time, without a key change", async () => {
    useCryptoStore.setState({ mode: "ready", notices: {} });
    render(<DMVerify dm={dm} />);
    expect(verify()?.textContent).toBe("Verify");
    await act(async () => verify()!.click());
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Compare codes with maya");
    expect(document.querySelector('[aria-label^="Safety code"]')?.textContent).toBe("36241 29770 3165093957 75827 55670");
    // The codes matching is all there is to it: no re-share offered.
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "The codes match")!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("is there whenever this computer has the account's key, and not otherwise", () => {
    const shown = (mode: DMKeyMode) => {
      // Under act: the earlier renders are still mounted, and follow the store.
      act(() => useCryptoStore.setState({ mode }));
      render(<DMVerify dm={dm} />);
      const there = !!verify();
      document.body.innerHTML = "";
      return there;
    };
    expect(shown("ready")).toBe(true);
    expect(shown("unset")).toBe(true);
    expect(shown("locked")).toBe(false);
    expect(shown("legacy")).toBe(false);
    expect(shown("starting")).toBe(false);
  });
});
