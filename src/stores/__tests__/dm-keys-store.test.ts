// The DM keys store's own rules (docs/E2EE.md): sends wait while someone's key change waits, and
// a computer answers a request to link only while the person has Add a computer open on it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";

const { handlers } = vi.hoisted(() => ({ handlers: [] as ((event: unknown) => void)[] }));
vi.mock("../../lib/ws.js", () => ({
  gateway: { send: vi.fn(), on: vi.fn((handler: (event: unknown) => void) => handlers.push(handler)), onConnect: vi.fn() },
}));

import { gateway } from "@/lib/ws.js";
import { DMKeyAccount, SendHeld } from "@/lib/dm-keys/account.js";
import { isConfirmedLink, LinkRequester, LinkResponder, type ConfirmedLink, type LinkMessage } from "@/lib/dm-keys/link.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";

type Sent = { type: string; payload: LinkMessage; to?: number };
const sent = () => vi.mocked(gateway.send).mock.calls.map(([event]) => event as unknown as Sent);
const deliver = (from: number, payload: unknown) => handlers.forEach((h) => h({ type: "dm_link", from, payload }));
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(async () => {
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  vi.restoreAllMocks();
  vi.mocked(gateway.send).mockClear();
  vi.spyOn(DMKeyAccount.prototype, "start").mockImplementation(async function (this: DMKeyAccount) {
    this.mode = "ready";
  });
  vi.spyOn(DMKeyAccount.prototype, "backupKeyForLink").mockReturnValue({ backupKey: new Uint8Array(32).fill(7), version: 3 });
  useCryptoStore.getState().reset();
  useAuthStore.setState({ user: { id: "u-noah", email: "noah@example.com", username: "noah" } });
  await useCryptoStore.getState().initialize();
});

/**
 * A new computer asking to link, as connection 9 of the account. If the old computer answers,
 * it reveals its key and returns the code it shows.
 */
async function newComputerAsks(): Promise<string | null> {
  const out: LinkMessage[] = [];
  const requester = new LinkRequester((message) => out.push(message), "u-noah");
  await requester.start();
  deliver(9, out.shift());
  await settle();
  const accept = sent().find((e) => e.payload.kind === "accept");
  if (!accept) return null;
  expect(accept.to).toBe(9);
  const code = await requester.accepted(1, (accept.payload as { publicKey: string }).publicKey);
  deliver(9, out.find((m) => m.kind === "reveal"));
  await settle();
  return code;
}

describe("the DM keys store", () => {
  it("holds a send while someone's key change waits for the person here", async () => {
    useCryptoStore.setState({ notices: { "u-maya": { userId: "u-maya", kind: "changed", contact: { keyId: "k2", publicKey: "", setUp: true, seenAt: "" } } } });
    await expect(useCryptoStore.getState().encryptDM("dm-1", "u-maya", "hi")).rejects.toBeInstanceOf(SendHeld);
  });

  it("ignores a request to link unless Add a computer is open here", async () => {
    expect(await newComputerAsks()).toBeNull();
    expect(useCryptoStore.getState().link).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("links only when the code typed is the new computer's", async () => {
    useCryptoStore.getState().listenForLink();
    const code = await newComputerAsks();
    expect(code).toMatch(/^\d{5} \d{5}$/);
    expect(useCryptoStore.getState().link).toMatchObject({ role: "old", step: "code" });
    for (let i = 0; i < 2; i++) {
      await useCryptoStore.getState().confirmLink("00000 00000");
      expect(useCryptoStore.getState().link).toMatchObject({ step: "code", attempts: i + 1 });
    }
    expect(sent().some((e) => e.payload.kind === "payload")).toBe(false);
    await useCryptoStore.getState().confirmLink(code!);
    expect(sent().some((e) => e.payload.kind === "payload" && e.to === 9)).toBe(true);
    // Then it shows its own code, for the person to type on the new computer.
    const link = useCryptoStore.getState().link;
    expect(link).toMatchObject({ role: "old", step: "show" });
    expect(link?.role === "old" && link.confirmCode).toMatch(/^\d{5} \d{5}$/);
    expect(link?.role === "old" && link.confirmCode).not.toBe(code);
    deliver(9, { kind: "done", requestId: sent().find((e) => e.payload.kind === "payload")!.payload.requestId });
    await settle();
    expect(useCryptoStore.getState().link).toMatchObject({ role: "old", step: "done" });
  });

  it("takes the backup key on the new computer only once the old computer's code is typed there", async () => {
    const joined = vi.spyOn(DMKeyAccount.prototype, "joinWithBackupKey").mockResolvedValue();
    await useCryptoStore.getState().startLink();
    const request = sent().find((e) => e.payload.kind === "request")!.payload as Extract<LinkMessage, { kind: "request" }>;
    // The old computer, as connection 4, answers; the person types the new computer's code there.
    const out: LinkMessage[] = [];
    const old = new LinkResponder((message) => out.push(message), "u-noah", 1, request);
    await old.accept();
    deliver(4, out.shift());
    await settle();
    const shown = useCryptoStore.getState().link;
    expect(shown).toMatchObject({ role: "new", step: "code" });
    await old.revealed(1, (sent().find((e) => e.payload.kind === "reveal")!.payload as { publicKey: string }).publicKey);
    const backupKey = new Uint8Array(32).fill(5);
    const oldCode = await old.confirm({ backupKey, version: 6 }, (shown as { code: string }).code);
    deliver(4, out.shift());
    await settle();
    // Held: nothing joined yet.
    expect(useCryptoStore.getState().link).toMatchObject({ role: "new", step: "confirm" });
    expect(joined).not.toHaveBeenCalled();
    await useCryptoStore.getState().finishLink("00000 00000");
    expect(useCryptoStore.getState().link).toMatchObject({ role: "new", step: "confirm", attempts: 1 });
    expect(joined).not.toHaveBeenCalled();
    await useCryptoStore.getState().finishLink(oldCode);
    expect(joined).toHaveBeenCalledTimes(1);
    const [key, version, link] = joined.mock.calls[0];
    expect(isConfirmedLink(link as ConfirmedLink, key, version)).toBe(true);
    expect([...key]).toEqual([...backupKey]);
    expect(useCryptoStore.getState().link).toMatchObject({ role: "new", step: "done" });
    expect(sent().some((e) => e.payload.kind === "done")).toBe(true);
  });

  it("stops the new computer after three wrong codes and tells the old one", async () => {
    const joined = vi.spyOn(DMKeyAccount.prototype, "joinWithBackupKey").mockResolvedValue();
    await useCryptoStore.getState().startLink();
    const request = sent().find((e) => e.payload.kind === "request")!.payload as Extract<LinkMessage, { kind: "request" }>;
    const out: LinkMessage[] = [];
    const old = new LinkResponder((message) => out.push(message), "u-noah", 1, request);
    await old.accept();
    deliver(4, out.shift());
    await settle();
    await old.revealed(1, (sent().find((e) => e.payload.kind === "reveal")!.payload as { publicKey: string }).publicKey);
    const code = (useCryptoStore.getState().link as { code: string }).code;
    await old.confirm({ backupKey: new Uint8Array(32), version: 2 }, code);
    deliver(4, out.shift());
    await settle();
    for (let i = 0; i < 3; i++) await useCryptoStore.getState().finishLink("12345 67890");
    expect(useCryptoStore.getState().link).toMatchObject({ role: "new", step: "failed" });
    expect(sent().some((e) => e.payload.kind === "cancel" && e.to === 4)).toBe(true);
    expect(joined).not.toHaveBeenCalled();
  });

  it("stops after three wrong codes and tells the new computer", async () => {
    useCryptoStore.getState().listenForLink();
    await newComputerAsks();
    for (let i = 0; i < 3; i++) await useCryptoStore.getState().confirmLink("12345 67890");
    expect(useCryptoStore.getState().link).toMatchObject({ role: "old", step: "refused" });
    expect(sent().some((e) => e.payload.kind === "cancel" && e.to === 9)).toBe(true);
    expect(sent().some((e) => e.payload.kind === "payload")).toBe(false);
  });

  it("drops linking messages that aren't the right shape", async () => {
    useCryptoStore.getState().listenForLink();
    deliver(9, { kind: "request", requestId: "r1", commitment: 5 });
    deliver(9, { kind: "request", requestId: "not an id!", commitment: "AAAA" });
    await settle();
    expect(useCryptoStore.getState().link).toMatchObject({ role: "old", step: "listening" });
    expect(sent()).toEqual([]);
  });
});
