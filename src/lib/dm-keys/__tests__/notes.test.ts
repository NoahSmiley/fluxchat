// Notes to yourself (docs/E2EE.md, "Notes to yourself"): the DM whose two people are the same
// account, sealed with the account's current key to itself. Every computer of the account reads
// them, after a rotation, a removal or a start over as before; nobody else does, the server can't
// make one, and nothing about people's keys (contacts, notices, safety codes, re-shares) applies.
import { describe, expect, it, vi } from "vitest";
import { decrypt, decryptV2, deriveDMKey, encrypt, encryptV2, messageHeader, newMessageId } from "@/lib/crypto.js";
import { newVaultKey } from "@/lib/password/vault.js";
import type { DMMessage } from "@/types/shared.js";
import {
  AFTER_REPLACED, COPIED, DECRYPTION_FAILED, DMKeysLocked, KEY_UNAVAILABLE, NotesNeedKeys,
} from "../account.js";
import { saveAccount } from "../local.js";
import { importPrivate, importPublic, toBase64 } from "../primitives.js";
import { newStoredKey, storedKeyId, type StoredKey } from "../ring.js";
import { Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const NOTES = "dm-aa";
const DM = "dm-ab";

/** Alice with a Mac (set up) and a laptop (by her password), Bob set up on his PC; her notes and their DM. */
async function world() {
  const server = new FakeServer();
  server.dm(NOTES, "alice", "alice");
  server.dm(DM, "alice", "bob");
  const vault = newVaultKey();
  const mac = new Computer(server, "Mac");
  await mac.signIn("alice");
  await mac.account.setUp(vault);
  const laptop = new Computer(server, "Laptop");
  await laptop.signIn("alice");
  expect(await laptop.account.unlock(vault)).toEqual({ ok: true });
  const bob = new Computer(server, "Bob's PC");
  await bob.signIn("bob");
  await bob.account.setUp(newVaultKey());
  await server.settle();
  return { server, mac, laptop, bob, vault };
}

/** The account key `c` sends with now (its ring's current). */
const currentOf = (c: Computer) => c.account.ring!.current;

/** Every key `c`'s ring holds, by id. */
async function ringKeys(c: Computer): Promise<Map<string, StoredKey>> {
  const out = new Map<string, StoredKey>();
  for (const k of c.account.ring?.keys ?? []) out.set(await storedKeyId(k), k);
  return out;
}

/** Whether `key`'s private half, with any of `publics` (and its own), opens `note`. */
async function opens(key: StoredKey, publics: JsonWebKey[], note: DMMessage): Promise<boolean> {
  const own = await importPrivate(key.privateKey);
  for (const pub of [key.publicKey, ...publics]) {
    const pair = await deriveDMKey(own, await importPublic(pub), note.dmChannelId);
    const header = messageHeader(note.ciphertext);
    const text = header
      ? await decryptV2(note.ciphertext, pair, { dmChannelId: note.dmChannelId, senderId: note.senderId }).catch(() => null)
      : await decrypt(note.ciphertext, pair).catch(() => null);
    if (text !== null) return true;
  }
  return false;
}

/** A rotation on `c`, as a password changed elsewhere and then entered there makes (stores/crypto.ts finishKeys). */
async function rotate(server: FakeServer, c: Computer): Promise<string> {
  await c.account.prepareKeyChange();
  const vault = await c.account.rotateKey(server.approve("alice"));
  await server.settle();
  return vault;
}

describe("notes to yourself", () => {
  it("are sealed with the account's current key to itself, and read on every computer of the account", async () => {
    const { mac, laptop } = await world();
    const note = await mac.send(NOTES, "alice", "buy milk");
    const header = messageHeader(note.ciphertext)!;
    expect(header).toMatchObject({ id: note.id, from: currentOf(mac), to: currentOf(mac), setUp: true });
    expect(await mac.read(note, "alice")).toBe("buy milk");
    expect(await laptop.read(note, "alice")).toBe("buy milk");
    const reply = await laptop.send(NOTES, "alice", "and eggs");
    expect(await mac.read(reply, "alice")).toBe("and eggs");
  });

  it("open with no key but the account's own: not Bob's, nor any key the server holds", async () => {
    const { server, mac, bob } = await world();
    const note = await mac.send(NOTES, "alice", "private");
    const alicePublics = [...(await ringKeys(mac)).values()].map((k) => k.publicKey);
    // Bob, with every key of his, as his app reads, and as raw keys with every key of Alice's.
    expect(await bob.read(note, "alice")).not.toBe("private");
    for (const key of await ringKeys(bob).then((m) => [...m.values()])) expect(await opens(key, alicePublics, note)).toBe(false);
    // A key of the server's own making, with every public key of Alice's it lists.
    const listed = [...server.user("alice").history.keys()].map((wire) => JSON.parse(atob(wire)) as JsonWebKey);
    expect(await opens(await newStoredKey(), listed, note)).toBe(false);
    // Alice's own key opens it, paired with itself.
    expect(await opens((await ringKeys(mac)).get(currentOf(mac))!, [], note)).toBe(true);
  });

  it("never ask the server for the account's own keys, and keep nothing about the account as a contact", async () => {
    const { server, mac, laptop } = await world();
    const asked = [vi.spyOn(mac.api, "getPublicKeys"), vi.spyOn(laptop.api, "getPublicKeys")];
    const note = await mac.send(NOTES, "alice", "mine");
    await laptop.account.theirKeyChanged("alice");
    expect(await laptop.read(note, "alice")).toBe("mine");
    expect(asked.flatMap((spy) => spy.mock.calls).filter(([id]) => id === "alice")).toEqual([]);
    expect(mac.account.local?.contacts.alice).toBeUndefined();
    expect(mac.account.ring?.contacts.alice).toBeUndefined();
    expect(mac.account.notices.size).toBe(0);
    expect(await mac.account.safetyCodeFor("alice")).toBeNull();
    expect(await mac.account.acknowledge("alice", currentOf(mac), true)).toBe(false);
    expect(await mac.account.receiveShares(NOTES, "alice")).toBe(false);
    await expect(mac.account.reshare(NOTES, "alice")).rejects.toThrow();
    expect(server.shares).toEqual([]);
  });

  it("after a rotation, earlier ones read everywhere, later ones use the new key, and a new computer reads both", async () => {
    const { server, mac, laptop } = await world();
    const before = await mac.send(NOTES, "alice", "before the rotation");
    const oldKey = currentOf(mac);
    const vault = await rotate(server, mac);
    expect(currentOf(mac)).not.toBe(oldKey);
    expect(currentOf(laptop)).toBe(currentOf(mac));
    const after = await laptop.send(NOTES, "alice", "after the rotation");
    expect(messageHeader(after.ciphertext)?.from).toBe(currentOf(mac));
    for (const c of [mac, laptop]) {
      expect(await c.read(before, "alice")).toBe("before the rotation");
      expect(await c.read(after, "alice")).toBe("after the rotation");
    }
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect(await pc.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    expect(await pc.read(before, "alice")).toBe("before the rotation");
    expect(await pc.read(after, "alice")).toBe("after the rotation");
  });

  it("a computer that hasn't heard of a rotation yet is refused by the server, and sends once it has", async () => {
    const { server, mac, laptop } = await world();
    laptop.goOffline();
    await rotate(server, mac);
    const stored = server.messages.length;
    await expect(laptop.send(NOTES, "alice", "written while it slept")).rejects.toThrow(/Not sent/);
    expect(server.messages.length).toBe(stored);
    expect(server.refusedNotes).toBe(1);
    // It wakes: it takes the new version in, and sends with the new key.
    laptop.goOnline();
    await laptop.account.start();
    await server.settle();
    const sent = await laptop.send(NOTES, "alice", "written once awake");
    expect(await mac.read(sent, "alice")).toBe("written once awake");
  });

  it("whoever had a replaced key can't add one after: not shown, as for any message", async () => {
    const { server, mac, laptop } = await world();
    const loot = (await ringKeys(mac)).get(currentOf(mac))!;
    const before = await mac.send(NOTES, "alice", "before");
    await rotate(server, mac);
    // What the old password could have taken (the account key then), forging a note after.
    const pair = await deriveDMKey(await importPrivate(loot.privateKey), await importPublic(loot.publicKey), NOTES);
    const id = newMessageId();
    const lootId = await storedKeyId(loot);
    const forged = server.forgeDm("alice", NOTES, await encryptV2("forged after", pair, { dmChannelId: NOTES, senderId: "alice" }, { id, from: lootId, to: lootId, setUp: true }), id);
    for (const c of [mac, laptop]) {
      expect(await c.read(forged, "alice")).toBe(AFTER_REPLACED);
      expect(await c.read(before, "alice")).toBe("before");
    }
  });

  it("after a removal, the removed computer opens nothing written since, and the rest read everything", async () => {
    const { server, mac, laptop } = await world();
    const before = await laptop.send(NOTES, "alice", "from the laptop");
    const loot = [...(await ringKeys(laptop)).values()];
    await mac.account.prepareKeyChange();
    const vault = await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    const after = await mac.send(NOTES, "alice", "after the removal");
    expect(await laptop.read(after, "alice")).not.toBe("after the removal");
    const publics = [...(await ringKeys(mac)).values()].map((k) => k.publicKey);
    for (const key of loot) expect(await opens(key, publics, after)).toBe(false);
    expect(await mac.read(before, "alice")).toBe("from the laptop");
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect(await pc.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    expect(await pc.read(before, "alice")).toBe("from the laptop");
    expect(await pc.read(after, "alice")).toBe("after the removal");
  });

  it("after a start over elsewhere, come back once a computer that had them is unlocked", async () => {
    const { server, mac } = await world();
    const before = await mac.send(NOTES, "alice", "kept on the Mac");
    // A reset by email no computer moved: a new computer opens nothing, and starts over.
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect(await pc.account.unlock(newVaultKey())).toMatchObject({ ok: false });
    await pc.account.prepareKeyChange();
    const vault = await pc.account.startOver(server.approve("alice"));
    await server.settle();
    expect(await pc.read(before, "alice")).toBe(KEY_UNAVAILABLE);
    const fresh = await pc.send(NOTES, "alice", "after starting over");
    // The Mac, signed in again with the new password, brings its keys in.
    await mac.signIn("alice");
    expect(await mac.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    await pc.account.start();
    await server.settle();
    for (const c of [mac, pc]) {
      expect(await c.read(before, "alice")).toBe("kept on the Mac");
      expect(await c.read(fresh, "alice")).toBe("after starting over");
    }
  });

  it("the server can't make one: not with a key of its own, not as Bob, not in the old format, not again under another id, not with a shared key", async () => {
    const { server, mac } = await world();
    const mine = (await ringKeys(mac)).get(currentOf(mac))!;
    const myId = currentOf(mac);
    const evil = await newStoredKey();
    const evilId = await storedKeyId(evil);
    const seal = async (text: string, from: StoredKey, to: JsonWebKey, header: { from: string; to: string }, senderId = "alice") => {
      const id = newMessageId();
      const pair = await deriveDMKey(await importPrivate(from.privateKey), await importPublic(to), NOTES);
      return server.forgeDm(senderId, NOTES, await encryptV2(text, pair, { dmChannelId: NOTES, senderId }, { id, ...header, setUp: true }), id);
    };
    // Its own key, both sides: no key of the account's.
    expect(await mac.read(await seal("own key", evil, evil.publicKey, { from: evilId, to: evilId }), "alice")).toBe(KEY_UNAVAILABLE);
    // From the account's key to its own (which it can work out from the account's public key).
    expect(await mac.read(await seal("half", evil, mine.publicKey, { from: myId, to: evilId }), "alice")).toBe(DECRYPTION_FAILED);
    expect(await mac.read(await seal("half", evil, mine.publicKey, { from: evilId, to: myId }), "alice")).toBe(DECRYPTION_FAILED);
    // The 0.6 format, sealed with the pair the server can work out.
    const v1Pair = await deriveDMKey(await importPrivate(evil.privateKey), await importPublic(mine.publicKey), NOTES);
    expect(await mac.read(server.forgeDm("alice", NOTES, await encrypt("v1", v1Pair), newMessageId()), "alice")).toBe(DECRYPTION_FAILED);
    // A real note shown as Bob's, or again under another id.
    const real = await mac.send(NOTES, "alice", "real");
    expect(await mac.read({ ...real, senderId: "bob" }, "alice")).toBe(DECRYPTION_FAILED);
    expect(await mac.read({ ...real, id: newMessageId() }, "alice")).toBe(COPIED);
    // A conversation key in the account's ring for the notes (a stolen computer could write one there).
    const planted = crypto.getRandomValues(new Uint8Array(32));
    mac.account.local!.conversationKeys = { [NOTES]: [toBase64(planted)] };
    await mac.account.start();
    const direct = await crypto.subtle.importKey("raw", planted, "AES-GCM", false, ["encrypt"]);
    const id = newMessageId();
    const shared = server.forgeDm("alice", NOTES, await encryptV2("shared", direct, { dmChannelId: NOTES, senderId: "alice" }, { id, from: myId, to: myId, setUp: true }), id);
    expect(await mac.read(shared, "alice")).toBe(DECRYPTION_FAILED);
    expect(await mac.read(real, "alice")).toBe("real");
  });

  it("don't open with another account's 0.6 key that this one reads its own old messages with on a shared computer", async () => {
    const { server, mac } = await world();
    // The install's 0.6 key, which another account signed in here took into its ring first: that
    // account holds it, and with the server's help could make a note with it.
    const theirs = await newStoredKey();
    await saveAccount(mac.idb, { ...mac.account.local!, legacyKey: theirs });
    await mac.account.start();
    expect(mac.account.local?.legacyKey).toEqual(theirs);
    const theirsId = await storedKeyId(theirs);
    const pair = await deriveDMKey(await importPrivate(theirs.privateKey), await importPublic(theirs.publicKey), NOTES);
    const id = newMessageId();
    const planted = server.forgeDm("alice", NOTES, await encryptV2("planted", pair, { dmChannelId: NOTES, senderId: "alice" }, { id, from: theirsId, to: theirsId, setUp: true }), id);
    expect(await mac.read(planted, "alice")).toBe(KEY_UNAVAILABLE);
    // Her own notes still read.
    const own = await mac.send(NOTES, "alice", "mine");
    expect(await mac.read(own, "alice")).toBe("mine");
  });

  it("aren't written by a computer without the account's keys", async () => {
    const server = new FakeServer();
    server.dm(NOTES, "alice", "alice");
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    expect(mac.account.mode).toBe("unset");
    await expect(mac.send(NOTES, "alice", "too early")).rejects.toThrow(NotesNeedKeys);
    await mac.account.setUp(newVaultKey());
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect(pc.account.mode).toBe("locked");
    await expect(pc.send(NOTES, "alice", "locked")).rejects.toThrow(DMKeysLocked);
    expect(server.messages).toEqual([]);
  });
});
