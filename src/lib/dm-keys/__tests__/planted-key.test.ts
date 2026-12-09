// A key pair a stolen computer writes into the account's ring while it is still in the account,
// never the account's current key (docs/E2EE.md, "Sending"): every computer that takes it in marks
// it replaced as of the version it came in with, so nothing sealed with it and dated after opens as
// the account's (a note, the account's own message in a DM, a contact's message to it), after the
// thief's removal or before. It came in through a walk, or through Put mine back from a server's
// copy the thief wrote it into. And nothing honest is hidden by that: keys that come into a ring
// without sending (a computer's 0.6 key when it joins, an old computer's key brought back after a
// start over, an earlier account key seen only after it was replaced) sealed only what is dated
// before.
import { describe, expect, it } from "vitest";
import { deriveDMKey, encryptV2, newMessageId } from "@/lib/crypto.js";
import { newVaultKey } from "@/lib/password/vault.js";
import type { DMMessage } from "@/types/shared.js";
import { AFTER_REPLACED, KEY_UNAVAILABLE } from "../account.js";
import { importPrivate, importPublic, keyId, parseWireKey } from "../primitives.js";
import { newStoredKey, storedKeyId, type StoredKey } from "../ring.js";
import { App06, Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";
import { ordinaryWrite } from "./hostile.js";

const NOTES = "dm-aa";
const DM = "dm-ab";

/** Alice's Mac (set up) and her stolen laptop (by her password, still in the account), Bob set up on his PC. */
async function world() {
  const server = new FakeServer();
  server.dm(NOTES, "alice", "alice");
  server.dm(DM, "alice", "bob");
  const vault = newVaultKey();
  const mac = new Computer(server, "Mac");
  await mac.signIn("alice");
  await mac.account.setUp(vault);
  const stolen = new Computer(server, "Stolen laptop");
  await stolen.signIn("alice");
  expect(await stolen.account.unlock(vault)).toEqual({ ok: true });
  const bob = new Computer(server, "Bob's PC");
  await bob.signIn("bob");
  await bob.account.setUp(newVaultKey());
  await server.settle();
  return { server, mac, stolen, bob, vault };
}

/**
 * The stolen computer writes `key` into the ring, an ordinary version by the server's rules (listing
 * only `devices`, when given): when the server took it.
 */
async function plant(server: FakeServer, stolen: Computer, key: StoredKey, devices?: (id: string) => boolean): Promise<string> {
  const ring = stolen.account.ring!;
  const listed = devices ? ring.devices.filter((d) => devices(d.id)) : ring.devices;
  expect(await ordinaryWrite(stolen, { ...ring, devices: listed, keys: [...ring.keys, key] })).toBe(true);
  await server.settle();
  const own = server.user("alice").backups.filter((b) => b.writer === stolen.account.local!.deviceId);
  return own[own.length - 1].createdAt;
}

/**
 * What whoever holds `key` makes with the server's help, dated now: a note of Alice's, her own
 * message to Bob, and Bob's message to her, each sealed with it.
 */
async function forgeries(server: FakeServer, key: StoredKey): Promise<DMMessage[]> {
  const id = await storedKeyId(key);
  const own = await importPrivate(key.privateKey);
  const bobWire = server.user("bob").current!;
  const bobJwk = parseWireKey(bobWire)!;
  const bobId = await keyId(bobJwk);
  const out: DMMessage[] = [];
  const forge = async (dm: string, senderId: string, theirs: JsonWebKey, from: string, to: string, text: string) => {
    const messageId = newMessageId();
    const pair = await deriveDMKey(own, await importPublic(theirs), dm);
    out.push(server.forgeDm(senderId, dm, await encryptV2(text, pair, { dmChannelId: dm, senderId }, { id: messageId, from, to, setUp: true }), messageId));
  };
  await forge(NOTES, "alice", key.publicKey, id, id, "forged note");
  await forge(DM, "alice", bobJwk, id, bobId, "forged as Alice's");
  await forge(DM, "bob", bobJwk, bobId, id, "forged as Bob's");
  return out;
}

/** What Alice's computer `c` shows for each: her notes, or her DM with Bob. */
const shown = (c: Computer, messages: DMMessage[]) => Promise.all(messages.map((m) => c.read(m, m.dmChannelId === NOTES ? "alice" : "bob")));

describe("a key pair a stolen computer plants in the ring", () => {
  it("opens nothing dated after it came in, before and after the thief's removal, on every computer that took it in", async () => {
    const { server, mac, stolen } = await world();
    const before = await mac.send(NOTES, "alice", "an honest note");
    const toBob = await mac.send(DM, "bob", "an honest message");
    const evil = await newStoredKey();
    const plantedAt = await plant(server, stolen, evil);
    // The Mac took it in, marked replaced as of the version it came with.
    expect((await Promise.all(mac.account.ring!.keys.map(storedKeyId))).includes(await storedKeyId(evil))).toBe(true);
    expect(mac.account.local!.replacedKeys?.[await storedKeyId(evil)]).toBe(plantedAt);

    // While the thief is still in the account, and after its removal.
    expect(await shown(mac, await forgeries(server, evil))).toEqual([AFTER_REPLACED, AFTER_REPLACED, AFTER_REPLACED]);
    await mac.account.prepareKeyChange();
    const vault = await mac.account.removeDevice(stolen.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    const late = await forgeries(server, evil);
    expect(await shown(mac, late)).toEqual([AFTER_REPLACED, AFTER_REPLACED, AFTER_REPLACED]);

    // A computer joining since marks it as of the version it joins from.
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect(await pc.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    expect(await shown(pc, await forgeries(server, evil))).toEqual([AFTER_REPLACED, AFTER_REPLACED, AFTER_REPLACED]);

    // Honest ones read everywhere.
    for (const c of [mac, pc]) {
      expect(await c.read(before, "alice")).toBe("an honest note");
      expect(await c.read(toBob, "bob")).toBe("an honest message");
    }
  });

  it("opens nothing dated after it came in from a server's copy the thief wrote it into, through Put mine back", async () => {
    const { server, mac, stolen, vault } = await world();
    const saved = backUp(server);
    // A computer joins (a version past the backup), then the server's database goes back to it.
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect(await pc.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    restore(server, saved);
    // The thief, a member of that copy, writes the key into it (with the copy's computers, the PC
    // not among them); the Mac finds the server behind.
    const evil = await newStoredKey();
    const sealed = server.user("alice").backups[server.user("alice").backups.length - 1].deviceKeys;
    const plantedAt = await plant(server, stolen, evil, (id) => !!sealed[id]);
    await mac.account.start();
    await server.settle();
    expect(mac.account.serverBehind).toBe(true);
    await mac.account.restoreServer();
    await server.settle();
    expect(mac.account.serverBehind).toBe(false);
    expect(mac.account.local!.replacedKeys?.[await storedKeyId(evil)]).toBe(plantedAt);
    expect(await shown(mac, await forgeries(server, evil))).toEqual([AFTER_REPLACED, AFTER_REPLACED, AFTER_REPLACED]);
  });
});

/** The server's users as a database backup holds them. */
function backUp(server: FakeServer) {
  const users = new Map([...server.users].map(([id, u]) => [id, {
    current: u.current, history: new Map(u.history), backups: [...u.backups], devices: new Map(u.devices),
    removedDevices: new Set(u.removedDevices), signingKeys: new Map(u.signingKeys), verifiers: new Map(u.verifiers),
  }]));
  return { users, sessions: server.saveSessions() };
}

/** The server's database restored from `saved`. */
function restore(server: FakeServer, saved: ReturnType<typeof backUp>) {
  for (const [id, u] of saved.users) Object.assign(server.user(id), u);
  server.restoreSessions(saved.sessions);
}

describe("keys that come into a ring without sending hide nothing honest", () => {
  it("an old computer's key brought back after a start over: earlier messages read on a computer that never held it", async () => {
    const server = new FakeServer();
    server.dm(NOTES, "alice", "alice");
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const bob = new Computer(server, "Bob's PC");
    await bob.signIn("bob");
    await bob.account.setUp(newVaultKey());
    await server.settle();
    const old = mac.account.ring!.current;
    const note = await mac.send(NOTES, "alice", "kept on the Mac");
    const toBob = await mac.send(DM, "bob", "from the Mac");
    const fromBob = await bob.send(DM, "alice", "to the Mac");
    // A reset by email no computer moved: a new computer starts over; another joins it.
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    await pc.account.prepareKeyChange();
    const vault = await pc.account.startOver(server.approve("alice"));
    await server.settle();
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    expect(await laptop.read(note, "alice")).toBe(KEY_UNAVAILABLE);
    // The Mac, signed in again with the password, brings its key in: it was never current for the
    // laptop, which marks it replaced as of that version; what it sealed is dated before.
    await mac.signIn("alice");
    expect(await mac.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    await laptop.account.start();
    await pc.account.start();
    await server.settle();
    expect(laptop.account.local!.replacedKeys?.[old]).toBeTruthy();
    for (const c of [laptop, pc, mac]) {
      expect(await c.read(note, "alice")).toBe("kept on the Mac");
      expect(await c.read(toBob, "bob")).toBe("from the Mac");
      expect(await c.read(fromBob, "bob")).toBe("to the Mac");
    }
  });

  it("an earlier account key seen only after it was replaced (the versions it sent in pruned): what it sealed reads", async () => {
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
    // The laptop sleeps through two rotations; the Mac writes with the key between.
    laptop.goOffline();
    await mac.account.prepareKeyChange();
    await mac.account.rotateKey(server.approve("alice"));
    await server.settle();
    const between = mac.account.ring!.current;
    await bob.account.theirKeyChanged("alice");
    await bob.account.acknowledge("alice", between);
    const note = await mac.send(NOTES, "alice", "with the key between");
    const toBob = await mac.send(DM, "bob", "to Bob with the key between");
    const fromBob = await bob.send(DM, "alice", "from Bob to the key between");
    await mac.account.prepareKeyChange();
    await mac.account.rotateKey(server.approve("alice"));
    await server.settle();
    // Every version that sent with it is gone (as the server prunes): the laptop meets it only in a
    // version that has moved on, where it comes in without sending.
    const user = server.user("alice");
    const sentWith = await Promise.all(user.backups.map(async (b) => (await keyId(parseWireKey(b.publicKey)!)) === between));
    user.backups = user.backups.filter((_, i) => !sentWith[i]);
    laptop.goOnline();
    await laptop.account.start();
    await server.settle();
    expect(laptop.account.ring!.current).toBe(mac.account.ring!.current);
    expect(laptop.account.local!.replacedKeys?.[between]).toBeTruthy();
    expect(await laptop.read(note, "alice")).toBe("with the key between");
    expect(await laptop.read(toBob, "bob")).toBe("to Bob with the key between");
    expect(await laptop.read(fromBob, "bob")).toBe("from Bob to the key between");
  });

  it("a computer's 0.6 key when it joins: what it and a 0.6 contact sealed with it reads", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Alice's Mac");
    const win = new Computer(server, "Alice's PC");
    const pc = new Computer(server, "Bob's PC");
    const aliceMac = new App06(server, mac.idb, "alice");
    const aliceWin = new App06(server, win.idb, "alice");
    const bob06 = new App06(server, pc.idb, "bob");
    await aliceMac.start();
    await aliceWin.start();
    // Bob's 0.6 app fetches Windows' key, and keeps it until it restarts.
    await bob06.start();
    const fromWin = await aliceWin.send(DM, "bob", "hi from Windows");
    const toWin = await bob06.send(DM, "alice", "to Windows");
    // Alice updates: the Mac sets up; Windows joins with her password, bringing its 0.6 key in.
    const vault = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(vault);
    await win.signIn("alice");
    expect(await win.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    await mac.account.start();
    await server.settle();
    const winKey = win.account.local!.installKey!;
    expect(mac.account.local!.replacedKeys?.[await storedKeyId(winKey)]).toBeTruthy();
    // Bob, still on 0.6, seals to that key after it came in: someone not set up, shown as before.
    const afterJoin = await bob06.send(DM, "alice", "still to Windows' key");
    for (const c of [mac, win]) {
      expect(await c.read(fromWin, "bob")).toBe("hi from Windows");
      expect(await c.read(toWin, "bob")).toBe("to Windows");
      expect(await c.read(afterJoin, "bob")).toBe("still to Windows' key");
    }
  });
});
