// The DM keys store's own rules (docs/E2EE.md): sends wait while someone's key change waits. The
// password flows are in dm-password.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { DMKeyAccount, SendHeld } from "@/lib/dm-keys/account.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";

beforeEach(async () => {
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  vi.restoreAllMocks();
  vi.spyOn(DMKeyAccount.prototype, "start").mockImplementation(async function (this: DMKeyAccount) {
    this.mode = "ready";
  });
  useCryptoStore.getState().reset();
  useAuthStore.setState({ user: { id: "u-noah", email: "noah@example.com", username: "noah" } });
  await useCryptoStore.getState().initialize();
});

describe("the DM keys store", () => {
  it("holds a send while someone's key change waits for the person here", async () => {
    useCryptoStore.setState({ notices: { "u-maya": { userId: "u-maya", kind: "changed", contact: { keyId: "k2", publicKey: "", setUp: true, seenAt: "" } } } });
    await expect(useCryptoStore.getState().encryptDM("dm-1", "u-maya", "hi")).rejects.toBeInstanceOf(SendHeld);
  });

  it("forgets the account's state on signing out", async () => {
    useCryptoStore.setState({ stuck: true, passwordChanged: true, change: { what: { kind: "start-over" }, busy: false, error: null } });
    useAuthStore.setState({ user: null });
    expect(useCryptoStore.getState()).toMatchObject({ mode: "starting", stuck: false, passwordChanged: false, change: null, restore: null });
  });
});
