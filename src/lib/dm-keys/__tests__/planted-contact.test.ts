// An entry for a contact that doesn't name its own key (docs/E2EE.md, "Key changes and the safety
// code"): a stolen computer of Alice's, before it is removed, writes Bob's entry as the id of the key
// she accepted for him with a key of the thief's, while the server names an older key of Bob's that
// her Mac still counts. Unchecked, the Mac seals to the thief's key, keeps it as Bob's (the thief
// then writes as Bob), and re-shares every earlier conversation key to it; comparing safety codes
// doesn't show it, as the code is the server's current key's. Every computer takes an entry only if
// its key id is the id of its key, made as every key id is: one that isn't is never taken, kept,
// signed, written or used, and the tamper alert says so.
import { describe, expect, it } from "vitest";
import { decryptV2, deriveDMKey, encryptV2, messageHeader, newMessageId } from "@/lib/crypto.js";
import { newVaultKey } from "@/lib/password/vault.js";
import type { DMMessage } from "@/types/shared.js";
import { SendHeld } from "../account.js";
import { aad, fromBase64, importPrivate, importPublic, keyId, open, parseWireKey, sign, toWireKey } from "../primitives.js";
import { contactStatement, newStoredKey, openRing, type ContactKey, type Ring, type StoredKey } from "../ring.js";
import { Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";
import { ordinaryWrite } from "./hostile.js";

const DM = "dm-ab";

/** The id of a key as the server hands it out. */
const idOf = (wire: string) => keyId(parseWireKey(wire)!);

/** What the tests reach inside an account for: the paths an entry is kept, written or taken over by. */
type Inside = {
  serial<T>(run: () => Promise<T>): Promise<T>;
  remember(userId: string, contact: ContactKey, sync?: boolean): Promise<void>;
  keptWire(known: ContactKey, keyId: string): Promise<string | null>;
  takeOverEntries(ring: Ring, deviceId: string): Promise<Ring>;
  write(build: (base: { ring: Ring; backupKey: Uint8Array; sealedKey: string }) => Promise<{ ring: Ring; backupKey: Uint8Array; sealedKey: string }>): Promise<void>;
};
const inside = (c: Computer) => c.account as unknown as Inside;

/**
 * Alice's Mac (set up) and her stolen laptop (by her password, still in the account); Bob set up on
 * his PC, whose key changed once, the new one accepted on the Mac. His older key still counts there
 * as his (it opens what he sent before).
 */
async function world() {
  const server = new FakeServer();
  server.dm(DM, "alice", "bob");
  const vault = newVaultKey();
  const mac = new Computer(server, "Mac");
  await mac.signIn("alice");
  await mac.account.setUp(vault);
  const stolen = new Computer(server, "Stolen laptop");
  await stolen.signIn("alice");
  expect(await stolen.account.unlock(vault)).toEqual({ ok: true });
  const pc = new Computer(server, "Bob's PC");
  await pc.signIn("bob");
  await pc.account.setUp(newVaultKey());
  await mac.send(DM, "bob", "hi");
  await pc.send(DM, "alice", "hi back");
  await server.settle();
  const older = server.user("bob").current!;
  await pc.account.prepareKeyChange();
  await pc.account.rotateKey(server.approve("bob"));
  await server.settle();
  const real = server.user("bob").current!;
  expect(await mac.account.acknowledge("bob", await idOf(real))).toBe(true);
  await mac.idle();
  expect(mac.account.ring!.contacts.bob).toMatchObject({ keyId: await idOf(real), publicKey: real, setUp: true });
  expect(mac.account.local!.contactKeys?.bob).toContain(await idOf(older));
  return { server, mac, stolen, pc, vault, older, real, thief: await newStoredKey() };
}

/** Bob's entry as the stolen computer writes it: the id of the key Alice accepted for him, the thief's key, signed by itself, dated now. */
async function plantedEntry(mac: Computer, stolen: Computer, thief: StoredKey): Promise<ContactKey> {
  const accepted = mac.account.ring!.contacts.bob;
  const entry: ContactKey = { ...accepted, publicKey: toWireKey(thief.publicKey), seenAt: new Date(Date.now() + 1000).toISOString(), by: stolen.account.local!.deviceId };
  delete entry.sig;
  return { ...entry, sig: await sign(stolen.account.local!.signingKey.privateKey, contactStatement("alice", "bob", entry)) };
}

/**
 * The stolen computer writes `entry` into the ring, an ordinary version by the server's rules, and
 * goes on as the thief's: it hears nothing more, so it doesn't write the version over as the app would.
 */
async function plant(stolen: Computer, entry: ContactKey): Promise<void> {
  stolen.goOffline();
  const ring = stolen.account.ring!;
  expect(await ordinaryWrite(stolen, { ...ring, contacts: { ...ring.contacts, bob: entry } })).toBe(true);
}

/** The ring of the server's latest version of Alice's keys, as `c` opens it. */
async function newestRing(server: FakeServer, c: Computer): Promise<Ring> {
  const backups = server.user("alice").backups;
  const newest = backups[backups.length - 1];
  return openRing(newest.data, fromBase64(c.account.local!.backupKey!), "alice", newest.version, await idOf(newest.publicKey));
}

/** The conversation key the thief shares with Alice's current key. */
async function thiefKey(server: FakeServer, thief: StoredKey): Promise<CryptoKey> {
  return deriveDMKey(await importPrivate(thief.privateKey), await importPublic(parseWireKey(server.user("alice").current!)!), DM);
}

/** What the thief reads of a message Alice sent, or null. */
async function thiefReads(server: FakeServer, thief: StoredKey, sent: DMMessage): Promise<string | null> {
  return decryptV2(sent.ciphertext, await thiefKey(server, thief), { dmChannelId: DM, senderId: "alice" }).catch(() => null);
}

/** Whether the thief opens the latest key share Alice sent, under either id the share could name. */
async function thiefOpensShare(server: FakeServer, thief: StoredKey, ids: string[]): Promise<boolean> {
  const share = server.shares[server.shares.length - 1];
  for (const id of ids) {
    if (await open(await thiefKey(server, thief), share.data, aad("flux-dm-reshare-v1", DM, "alice", id)).then(() => true, () => false)) return true;
  }
  return false;
}

/** A message the thief seals with its key as Bob's, to Alice's current key, the server's help. */
async function forgeAsBob(server: FakeServer, thief: StoredKey, text: string): Promise<DMMessage> {
  const id = newMessageId();
  const header = { id, from: await keyId(thief.publicKey), to: await idOf(server.user("alice").current!), setUp: true };
  return server.sendDm("bob", DM, await encryptV2(text, await thiefKey(server, thief), { dmChannelId: DM, senderId: "bob" }, header), 1, false, id);
}

/** Every entry for Bob that `c` keeps: in its own record, the ring it trusts, and the ring in use. */
function keptForBob(c: Computer): ContactKey[] {
  const local = c.account.local!;
  return [local.contacts.bob, local.ring?.contacts.bob, c.account.ring?.contacts.bob].filter((e): e is ContactKey => !!e);
}

describe("an entry for someone that doesn't name its own key", () => {
  it("isn't taken from a version: the Mac seals to, keeps and re-shares to Bob's own key, and a server naming his older key changes nothing", async () => {
    const { server, mac, stolen, pc, older, real, thief } = await world();
    const thiefWire = toWireKey(thief.publicKey);
    const thiefId = await keyId(thief.publicKey);
    await mac.send(DM, "bob", "an earlier message");
    await plant(stolen, await plantedEntry(mac, stolen, thief));
    await mac.idle();
    expect(mac.account.alert).toBe("tampered");
    for (const entry of keptForBob(mac)) expect(entry.publicKey).toBe(real);
    // The Mac wrote over that version: the account's copy on the server names Bob's own key.
    expect((await newestRing(server, mac)).contacts.bob.publicKey).toBe(real);

    // The server names Bob's older key, which the Mac still counts as his: it seals to the one accepted.
    server.user("bob").current = older;
    mac.account.clearCaches();
    const sent = await mac.send(DM, "bob", "to Bob's own key");
    expect(messageHeader(sent.ciphertext)?.to).toBe(await idOf(real));
    expect(await pc.read(sent, "alice")).toBe("to Bob's own key");
    expect(await thiefReads(server, thief, sent)).toBeNull();

    // Nothing of the thief's is kept as Bob's: a message it seals as his, which the server lists as
    // one of his keys, isn't shown as his.
    for (const entry of keptForBob(mac)) expect(entry.opened ?? []).not.toContain(thiefWire);
    expect(mac.account.local!.contactKeys?.bob).not.toContain(thiefId);
    server.user("bob").history.set(thiefWire, { firstSeen: "", lastSeen: "9" });
    mac.account.clearCaches();
    expect(await mac.read(await forgeAsBob(server, thief, "the thief, as Bob"), "bob")).toMatch(/^\[encrypted message/);

    // Re-sharing seals the history to Bob's own key: the thief opens none of it.
    await mac.account.reshare(DM, "bob");
    expect(await thiefOpensShare(server, thief, [await idOf(real), thiefId])).toBe(false);
  });

  it("isn't taken on a new computer's first look at the account, and the version is written over", async () => {
    const { server, mac, stolen, vault, real, thief } = await world();
    const thiefWire = toWireKey(thief.publicKey);
    mac.goOffline();
    await plant(stolen, await plantedEntry(mac, stolen, thief));
    await server.settle();
    const win = new Computer(server, "Windows");
    await win.signIn("alice");
    expect(await win.account.unlock(vault)).toEqual({ ok: true });
    await win.idle();
    expect(win.account.alert).toBe("tampered");
    for (const entry of keptForBob(win)) expect(entry.publicKey).not.toBe(thiefWire);
    expect((await newestRing(server, win)).contacts.bob?.publicKey).not.toBe(thiefWire);
    const sent = await win.send(DM, "bob", "from Windows");
    expect(messageHeader(sent.ciphertext)?.to).toBe(await idOf(real));
    expect(await thiefReads(server, thief, sent)).toBeNull();
    for (const entry of keptForBob(win)) expect(entry.publicKey).not.toBe(thiefWire);
    // The Mac, back, writes Bob's entry back as it keeps it.
    mac.goOnline();
    await mac.account.start();
    await mac.idle();
    expect((await newestRing(server, mac)).contacts.bob.publicKey).toBe(real);
  });

  it("kept before computers checked (an app without the check took it): dropped where it is used, with the alert, and nothing is sealed, kept or re-shared to it", async () => {
    const { server, mac, stolen, pc, older, real, thief } = await world();
    const thiefWire = toWireKey(thief.publicKey);
    const entry = await plantedEntry(mac, stolen, thief);
    /** As an app before the check left it: the entry taken into the rings the Mac keeps. */
    const keptPlanted = () => {
      const local = mac.account.local!;
      local.ring = { ...local.ring!, contacts: { ...local.ring!.contacts, bob: entry } };
      mac.account.ring = { ...mac.account.ring!, contacts: { ...mac.account.ring!.contacts, bob: entry } };
      mac.account.dismissAlert();
    };
    const dropped = () => {
      expect(mac.account.alert).toBe("tampered");
      for (const e of keptForBob(mac)) expect(e.publicKey).not.toBe(thiefWire);
    };

    // Sending, the server naming Bob's older key: held, and nothing sealed.
    server.user("bob").current = older;
    mac.account.clearCaches();
    keptPlanted();
    const messages = server.messages.length;
    await expect(mac.send(DM, "bob", "to the thief?")).rejects.toBeInstanceOf(SendHeld);
    expect(server.messages.length).toBe(messages);
    dropped();

    // Re-sharing: refused, and nothing shared.
    server.user("bob").current = real;
    mac.account.clearCaches();
    keptPlanted();
    const shares = server.shares.length;
    await expect(mac.account.reshare(DM, "bob")).rejects.toThrow();
    expect(server.shares.length).toBe(shares);
    dropped();

    // Reading Bob's message: it reads, and the key that opened it isn't kept on the planted entry.
    keptPlanted();
    expect(await mac.read(await pc.send(DM, "alice", "the real Bob"), "bob")).toBe("the real Bob");
    dropped();

    // Kept, re-signed, taken over or written by any other path: never.
    keptPlanted();
    await inside(mac).remember("bob", entry);
    dropped();
    expect(await inside(mac).keptWire(entry, entry.keyId)).not.toBe(thiefWire);
    mac.account.dismissAlert();
    const ring = mac.account.ring!;
    const taken = await inside(mac).takeOverEntries({ ...ring, contacts: { ...ring.contacts, bob: entry } }, stolen.account.local!.deviceId);
    expect(taken.contacts.bob).toBeUndefined();
    expect(mac.account.alert).toBe("tampered");
    mac.account.dismissAlert();
    await inside(mac).serial(() => inside(mac).write(async (base) => ({ ...base, ring: { ...base.ring, contacts: { ...base.ring.contacts, bob: entry } } })));
    expect((await newestRing(server, mac)).contacts.bob?.publicKey).not.toBe(thiefWire);
    expect(mac.account.alert).toBe("tampered");
  });

  it("is never one an app makes: every entry Alice's computers keep, after setting up, accepting and reading, names its key", async () => {
    const { mac, stolen } = await world();
    for (const c of [mac, stolen]) {
      for (const entry of keptForBob(c)) expect(await idOf(entry.publicKey)).toBe(entry.keyId);
      expect(c.account.alert).toBeNull();
    }
  });
});
