// Reading with every candidate key: the report's failure (sim.mjs) is that one derived key was
// tried per conversation, so a message under any other pair of keys was lost.
import { describe, expect, it, vi } from "vitest";
import * as messages from "@/lib/crypto.js";
import { Conversation, type MyKey, type TheirKey } from "../candidates.js";
import { generateEcdhPair } from "../primitives.js";

const DM = "dm-1";

async function person(name: string) {
  const pair = await generateEcdhPair();
  return { mine: { id: name, privateKey: pair.privateKey } as MyKey, theirs: { id: name, publicKey: pair.publicKey } as TheirKey };
}

describe("candidate keys", () => {
  it("reads messages sent under every pair of keys either side has had", async () => {
    const [a1, a2, b1, b2] = await Promise.all(["a1", "a2", "b1", "b2"].map(person));
    const sealed = async (from: MyKey, to: TheirKey, text: string) => messages.encrypt(text, await messages.deriveDMKey(from.privateKey, to.publicKey, DM));
    const history = [
      await sealed(a1.mine, b1.theirs, "a1 to b1"),
      await sealed(b1.mine, a2.theirs, "b1 to a2"),
      await sealed(a2.mine, b2.theirs, "a2 to b2"),
      await sealed(b2.mine, a1.theirs, "b2 to a1"),
    ];
    // Alice holds both her keys and knows both of Bob's.
    const alice = new Conversation(DM, [a2.mine, a1.mine], [b2.theirs, b1.theirs]);
    expect(await Promise.all(history.map((m) => alice.open(m)))).toEqual(["a1 to b1", "b1 to a2", "a2 to b2", "b2 to a1"]);
    // Bob, with only b1 left, reads what b1 was part of; the rest fails cleanly.
    const bob = new Conversation(DM, [b1.mine], [a1.theirs, a2.theirs]);
    expect(await Promise.all(history.map((m) => bob.open(m)))).toEqual(["a1 to b1", "b1 to a2", null, null]);
    // Junk is just unreadable.
    expect(await bob.open("not base64!")).toBeNull();
    expect(await bob.open(btoa("too short"))).toBeNull();
  });

  it("tries the key that last worked first", async () => {
    const [a1, a2, a3, b1] = await Promise.all(["a1", "a2", "a3", "b1"].map(person));
    const key = await messages.deriveDMKey(a3.mine.privateKey, b1.theirs.publicKey, DM);
    const conv = new Conversation(DM, [b1.mine], [a1.theirs, a2.theirs, a3.theirs]);
    const decrypt = vi.spyOn(messages, "decrypt");
    expect(await conv.open(await messages.encrypt("first", key))).toBe("first");
    expect(decrypt).toHaveBeenCalledTimes(3);
    decrypt.mockClear();
    expect(await conv.open(await messages.encrypt("second", key))).toBe("second");
    expect(decrypt).toHaveBeenCalledTimes(1);
    decrypt.mockRestore();
  });

  it("reads with conversation keys shared directly, and hands on all but the current pair", async () => {
    const [a1, a2, b1] = await Promise.all(["a1", "a2", "b1"].map(person));
    const direct = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const conv = new Conversation(DM, [b1.mine], [a2.theirs, a1.theirs], [direct]);
    expect(await conv.open(await messages.encrypt("shared", direct))).toBe("shared");

    const raw = async (k: CryptoKey) => [...new Uint8Array(await crypto.subtle.exportKey("raw", k))].join();
    const earlier = await Promise.all((await conv.earlierKeys("a2")).map(async (k) => [...k].join()));
    expect(earlier).toEqual([await raw(await conv.pairKey(b1.mine, a1.theirs)), await raw(direct)]);
    expect(earlier).not.toContain(await raw(await conv.pairKey(b1.mine, a2.theirs)));
  });
});
