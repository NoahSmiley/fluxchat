// Sixth review of the DM keys (2026-12-07, cleanup 42ff062a): what the conversation offers. Each
// test FAILS while the problem is there.
import { act } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import type { DMChannel } from "@/types/shared.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { DMKeysGate } from "../DMKeysGate.js";

setupRender();

const dm: DMChannel = { id: "dm-1", otherUser: { id: "u-maya", username: "maya", image: null }, createdAt: "" };
const initial = useCryptoStore.getState();
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);

beforeEach(() => {
  useCryptoStore.setState(initial, true);
  useCryptoStore.setState({ receiveShares: async () => {} });
});

describe("review 6, the conversation's key alerts", () => {
  it("R6-7. after Got it on \"A computer you removed is back\", sending stays refused and nothing offers to remove it again until the app restarts", async () => {
    // The account as DMKeyAccount leaves it after dismissAlert(): the alert is gone, the lost
    // removal is not, and encrypt() refuses every message with RemovalLost ("Remove it again
    // first"). Settings, Privacy lists the ring's computers, which leave a removed one out.
    useCryptoStore.setState({ mode: "ready", alert: "removal-lost", lostRemoval: { id: "old-laptop", name: "Old laptop" } });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(button("Remove Old laptop again")).toBeDefined();
    await act(async () => button("Got it")!.click());
    // Still refused: the person needs the way to remove it again.
    expect(useCryptoStore.getState().lostRemoval).not.toBeNull();
    expect(button("Remove Old laptop again"), "no button removes it again once the alert is dismissed").toBeDefined();
  });
});
