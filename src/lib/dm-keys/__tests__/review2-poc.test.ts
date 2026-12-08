// Second adversarial review of the DM keys (2026-12-06, b4b4177). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the attack works; the failure message shows what leaked
// or what was lost. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import type { KeyBackup, PublicKeyHistory } from "@/lib/api/dmKeys.js";
import { decrypt, deriveDMKey, encrypt } from "@/lib/crypto.js";
import { DECRYPTION_FAILED, type DMKeysApi } from "../account.js";
import { Conversation, type MyKey, type TheirKey } from "../candidates.js";
import {
  fromBase64, generateDeviceKey, importPrivate, importPublic, keyId, parseWireKey, randomBytes, toBase64, toWireKey,
} from "../primitives.js";
import { generateRecoveryKey, openBackupKey } from "../recovery-key.js";
import { newStoredKey, openForDevice, openRing, sealForDevice, sealRing, type Ring, type StoredKey } from "../ring.js";
import { writeFields } from "../versions.js";
import { App06, Computer, link } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

/** A server whose answers to one user the test can rewrite (a malicious or compromised server). */
function hostileServer(a = "alice", b = "bob") {
  const server = new FakeServer();
  server.dm(DM, a, b);
  const honest = server.apiFor.bind(server);
  const overrides = new Map<string, Partial<DMKeysApi>>();
  server.apiFor = (userId: string) => {
    const api = honest(userId);
    return new Proxy(api, { get: (target, name: keyof DMKeysApi) => overrides.get(userId)?.[name] ?? target[name] });
  };
  return { server, honest, overrides };
}

async function myKeys(keys: StoredKey[]): Promise<MyKey[]> {
  return Promise.all(keys.map(async (k) => ({ id: await keyId(k.publicKey), privateKey: await importPrivate(k.privateKey) })));
}

async function theirKeys(server: FakeServer, userId: string): Promise<TheirKey[]> {
  const out: TheirKey[] = [];
  for (const wire of server.user(userId).history.keys()) {
    const jwk = parseWireKey(wire);
    if (jwk) out.push({ id: await keyId(jwk), publicKey: await importPublic(jwk) });
  }
  return out;
}

/** The conversation key the holder of `privateKey` shares with whoever has `wirePublic`. */
async function conversationKey(privateKey: StoredKey, wirePublic: string): Promise<CryptoKey> {
  return deriveDMKey(await importPrivate(privateKey.privateKey), await importPublic(parseWireKey(wirePublic)!), DM);
}

const readOrNull = (ciphertext: string, key: CryptoKey) => decrypt(ciphertext, key).catch(() => null);

/** Whether any version on the server opens with `recovery` (what unlocking a new computer needs). */
async function recoveryOpensAnything(server: FakeServer, userId: string, recovery: string): Promise<boolean> {
  for (const b of server.user(userId).backups) {
    try {
      const backupKey = await openBackupKey(b.sealedKey, recovery, userId);
      await openRing(b.data, backupKey, userId, b.version, await keyId(parseWireKey(b.publicKey)!));
      return true;
    } catch {
      // Not this one.
    }
  }
  return false;
}

describe("review 2 PoCs", () => {
  it("R2-1. nine junk versions from a stolen session end the recovery key, linking and new recovery keys, for good", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const win = new Computer(server, "Windows");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await win.signIn("alice");
    await win.account.unlock(recovery);
    await server.settle();
    expect(await recoveryOpensAnything(server, "alice", recovery)).toBe(true);

    // Overnight both computers are asleep. A stolen session token (no Athion approval) writes nine
    // versions that keep the account's key (so no approval is asked) and copy its sealed key (so
    // pruning, which keeps one version per sealed key, keeps none of the real ones).
    mac.goOffline();
    win.goOffline();
    const thief = server.apiFor("alice");
    const refused: (number | undefined)[] = [];
    for (let i = 0; i < 9; i++) {
      const latest = (await thief.getKeyBackup()).backup!;
      refused.push(await thief.putKeyBackup({
        expectedVersion: latest.version, publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: {},
        data: toBase64(randomBytes(100)), pastPublicKeys: [], writeVerifier: toBase64(randomBytes(32)),
      }).then(() => undefined, (e: { status?: number }) => e.status));
    }
    // Only one of the account's computers, holding the backup key, writes now: all nine are refused.
    expect(refused).toEqual(Array(9).fill(403));
    // In the morning both computers start, see a gap, keep their keys and write nothing (by design).
    await mac.signIn("alice");
    await win.signIn("alice");
    await server.settle();

    const fresh = new Computer(server, "New laptop");
    await fresh.signIn("alice");
    const unlock = await fresh.account.unlock(recovery);
    const another = new Computer(server, "Another laptop");
    await another.signIn("alice");
    const linked = await link(another, mac).then(() => "linked", (e: Error) => e.message);
    const newRecoveryKey = await mac.account.replaceRecoveryKey(generateRecoveryKey()).then(() => "replaced", (e: Error) => e.message);
    expect({
      modes: [mac.account.mode, win.account.mode],
      recoveryKeyOpensABackup: await recoveryOpensAnything(server, "alice", recovery),
      unlock,
      linked,
      newRecoveryKey,
    }).toEqual({ modes: ["ready", "ready"], recoveryKeyOpensABackup: true, unlock: { ok: true }, linked: "linked", newRecoveryKey: "replaced" });
  });

  it("R2-2. a server that shows its own key as a set-up contact's for one fetch can forge their messages from then on, unwarned", async () => {
    const { server, honest, overrides } = hostileServer();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "first sighting");
    await server.settle();
    expect(mac.account.ring!.contacts.bob).toMatchObject({ setUp: true });

    const serverKey = await newStoredKey();
    const wire = toWireKey(serverKey.publicKey);
    // 1. One fetch (after a dm_key_changed the server sends whenever it likes) shows its key as Bob's current.
    overrides.set("alice", {
      getPublicKeys: async (id): Promise<PublicKeyHistory> => {
        const real = await honest("alice").getPublicKeys(id);
        return id === "bob" ? { ...real, current: wire, keys: [{ publicKey: wire }, ...real.keys] } : real;
      },
    });
    await mac.account.theirKeyChanged("bob");
    const warnedWhileSwapped = mac.account.notices.has("bob");
    // 2. The next fetch is Bob's real key again, with the server's key left among his older ones.
    overrides.set("alice", {
      getPublicKeys: async (id): Promise<PublicKeyHistory> => {
        const real = await honest("alice").getPublicKeys(id);
        return id === "bob" ? { ...real, keys: [...real.keys, { publicKey: wire }] } : real;
      },
    });
    await mac.account.theirKeyChanged("bob");
    await server.settle();
    // 3. A message "from Bob" that only the server's key opens.
    const forged = server.sendDm("bob", DM, await encrypt("Bob here: new number, send the code to 555-0100", await conversationKey(serverKey, server.user("alice").current!)));
    const shown = await mac.read(forged, "bob");
    expect({ warnedWhileSwapped, shown, warnedNow: mac.account.notices.has("bob") })
      .toEqual({ warnedWhileSwapped: true, shown: DECRYPTION_FAILED, warnedNow: true });
  });

  it("R2-3. an old signed version served under a newer number undoes a removal: the removed laptop reads what comes next", async () => {
    const { server, honest, overrides } = hostileServer();
    const mac = new Computer(server, "Mac");
    const win = new Computer(server, "Windows");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [win, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi bob"); // the Mac meets Bob and writes a version, signed by the Mac
    await server.settle();
    const winId = win.account.local!.deviceId;
    const laptopId = laptop.account.local!.deviceId;
    // An old version one of her computers signed, with a seal for Windows. (Which computer writes
    // the pin for Bob first is a race: all of hers hear that Bob set up.)
    const old = [...server.user("alice").backups].reverse().find((b) => b.writer && b.deviceKeys[winId])!;
    expect(old).toBeTruthy();

    await mac.account.removeDevice(laptopId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await pc.account.acknowledge("alice");
    const removal = server.user("alice").backups[server.user("alice").backups.length - 1].version;
    expect(win.account.local!.version).toBe(removal);
    expect(win.account.ring!.removedDevices).toContain(laptopId);

    // The server answers that "version removal+1" is the Mac's old version (whose own number,
    // signature and seals still say version old.version), and that the latest is some junk.
    const junk: KeyBackup = {
      version: removal + 2, publicKey: server.user("alice").current!, sealedKey: toBase64(randomBytes(60)), deviceKeys: {},
      data: toBase64(randomBytes(100)), createdAt: new Date().toISOString(), writer: null, signature: null,
    };
    overrides.set("alice", {
      getKeyBackup: async (version?: number) => {
        if (version === undefined || version === removal + 2) return { backup: junk };
        if (version === removal + 1) return { backup: old };
        return honest("alice").getKeyBackup(version);
      },
    });
    await win.signIn("alice"); // Windows' next start
    const secret = await win.send(DM, "bob", "sent after the laptop was removed").catch(() => null);
    const laptopRead = secret ? await laptop.read(secret, "bob") : null;
    expect({
      laptopStillRemoved: win.account.ring!.removedDevices.includes(laptopId),
      sameBackupKeyAsLaptop: win.account.local!.backupKey === laptop.account.local!.backupKey,
      laptopRead,
    // The latest the server shows seals the backup key for no computer, so the real server would
    // drop what Windows sends: it sends nothing, and the laptop has nothing to read (review 6, R6-2).
    }).toEqual({ laptopStillRemoved: true, sameBackupKeyAsLaptop: false, laptopRead: null });
  });

  it("R2-4. a stolen session sets up an account that hasn't yet: contacts switch to its key silently, the owner is locked out", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Alice's Mac");
    await mac.signIn("alice"); // updated, chose "Later": not set up yet
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await pc.send(DM, "alice", "hi alice"); // Bob meets Alice (not set up)
    await server.settle();
    expect(mac.account.mode).toBe("unset");

    // Alice's stolen session writes the first version: setting up needs a fresh approval now, which
    // a stolen session can't get, so the server refuses it.
    server.requireSetupApproval = true;
    const thiefKey = await newStoredKey();
    const thief = server.apiFor("alice");
    const refused = await thief.putKeyBackup({
      expectedVersion: 0, publicKey: toWireKey(thiefKey.publicKey), sealedKey: toBase64(randomBytes(60)), deviceKeys: {},
      data: toBase64(randomBytes(100)), pastPublicKeys: [], writeVerifier: toBase64(randomBytes(32)),
    }).then(() => null, (e: { status?: number }) => e.status);
    expect(refused).toBe(403);
    // A server in the thief's hands does it anyway: it says Alice is set up with the thief's key.
    const thiefWire = toWireKey(thiefKey.publicKey);
    server.user("alice").history.set(thiefWire, { firstSeen: "", lastSeen: "" });
    server.user("alice").current = thiefWire;
    server.user("alice").backups.push({
      version: 1, publicKey: thiefWire, sealedKey: toBase64(randomBytes(60)), deviceKeys: {}, data: toBase64(randomBytes(100)),
      createdAt: new Date().toISOString(), writer: null, signature: null,
    });
    await pc.account.theirKeyChanged("alice");
    await server.settle();
    const secret = await pc.send(DM, "alice", "the door code is 4512").catch(() => null);
    const thiefRead = secret ? await readOrNull(secret.ciphertext, await conversationKey(thiefKey, server.user("bob").current!)) : null;
    expect({ aliceMode: mac.account.mode, bobWarned: pc.account.notices.has("alice"), thiefRead })
      .toEqual({ aliceMode: expect.stringMatching(/unset|ready/), bobWarned: true, thiefRead: null });
  });

  it("R2-5. a computer about to be removed swaps another computer's device key in the ring; the removal then hands it the new backup key", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const win = new Computer(server, "Windows");
    const laptop = new Computer(server, "Stolen laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [win, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();

    // Before Alice notices the laptop is gone, the thief writes one ordinary version with the backup
    // key the laptop holds: the same ring, but Windows' entry carries a device key of the thief's.
    const winId = win.account.local!.deviceId;
    const laptopId = laptop.account.local!.deviceId;
    const planted = await generateDeviceKey();
    const backupKey = fromBase64(laptop.account.local!.backupKey!);
    const latest = (await laptop.api.getKeyBackup()).backup!;
    const version = latest.version + 1;
    const ring: Ring = {
      ...laptop.account.ring!,
      devices: laptop.account.ring!.devices.map((d) => (d.id === winId ? { ...d, publicKey: planted.publicKey } : d)),
    };
    const deviceKeys: Record<string, string> = {};
    for (const d of ring.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
    // The server takes it from the laptop (its own session, holding the backup key); put there
    // directly rather than rebuilt with the laptop's signature and write key.
    server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version), writer: null, signature: null,
    }, (await writeFields(backupKey, null, "alice")).writeVerifier);
    await server.settle();
    // Settings > Privacy shows the same three computers, same names: nothing to see.
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Mac", "Stolen laptop", "Windows"]);

    await mac.account.removeDevice(laptopId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await pc.account.acknowledge("alice");
    const secret = await pc.send(DM, "alice", "sent after the laptop was removed");
    // A v2 message opens only as the message it is, read by Alice: the same opening reads it with
    // the Mac's own keys, so a null below means the thief's keys don't open it.
    const reading = { messageId: secret.id, senderId: secret.senderId, me: "alice" };
    const ownRead = await new Conversation(DM, await myKeys(mac.account.ring!.keys), await theirKeys(server, "bob")).open(secret.ciphertext, reading);

    // The thief opens the new backup key with the key it planted under Windows' id.
    const newest = server.user("alice").backups[server.user("alice").backups.length - 1];
    let stolenRead: string | null = null;
    try {
      const stolen = await openForDevice(newest.deviceKeys[winId], planted.privateKey, "alice", winId, newest.version);
      const loot = await openRing(newest.data, stolen, "alice", newest.version, await keyId(parseWireKey(newest.publicKey)!));
      stolenRead = await new Conversation(DM, await myKeys(loot.keys), await theirKeys(server, "bob")).open(secret.ciphertext, reading);
    } catch {
      // The secure outcome: the removal's backup key reaches only the remaining computers.
    }
    expect({ ownRead, stolenRead, windowsHasNewKey: win.account.local!.backupKey !== laptop.account.local!.backupKey })
      .toEqual({ ownRead: "sent after the laptop was removed", stolenRead: null, windowsHasNewKey: true });
  });

  it("R2-5b. the same kind of write plants a future-dated 'accepted' key for a contact: a server that hands it out then reads what is sent", async () => {
    const { server, honest, overrides } = hostileServer();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Stolen laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();

    const evil = await newStoredKey();
    const evilWire = toWireKey(evil.publicKey);
    const evilId = await keyId(evil.publicKey);
    const backupKey = fromBase64(laptop.account.local!.backupKey!);
    const latest = (await laptop.api.getKeyBackup()).backup!;
    const version = latest.version + 1;
    const base = laptop.account.ring!;
    const ring: Ring = {
      ...base,
      contacts: { ...base.contacts, bob: { ...base.contacts.bob, keyId: evilId, publicKey: evilWire, setUp: true, seenAt: "2099-01-01T00:00:00.000Z", seen: [evilId] } },
    };
    const deviceKeys: Record<string, string> = {};
    for (const d of ring.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
    // The server takes it from the laptop (its own session, holding the backup key); put there
    // directly rather than rebuilt with the laptop's signature and write key.
    server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version), writer: null, signature: null,
    }, (await writeFields(backupKey, null, "alice")).writeVerifier);
    await server.settle();
    // Later (even after the laptop is removed), the server hands out the planted key as Bob's.
    overrides.set("alice", {
      getPublicKeys: async (id): Promise<PublicKeyHistory> => {
        const real = await honest("alice").getPublicKeys(id);
        return id === "bob" ? { ...real, current: evilWire, keys: [{ publicKey: evilWire }, ...real.keys] } : real;
      },
    });
    await mac.signIn("alice");
    const secret = await mac.send(DM, "bob", "something private").catch(() => null);
    const read = secret ? await readOrNull(secret.ciphertext, await conversationKey(evil, server.user("alice").current!)) : null;
    expect({ warned: mac.account.notices.has("bob"), read }).toEqual({ warned: true, read: null });
  });

  it("R2-6. a contact's app that was offline during a removal keeps sealing to the removed computer's key after it reconnects", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Alice's Mac");
    const bobPc = new Computer(server, "Bob's PC");
    const bobLaptop = new Computer(server, "Bob's stolen laptop");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    const bobRecovery = generateRecoveryKey();
    await bobPc.signIn("bob");
    await bobPc.account.setUp(bobRecovery);
    await bobLaptop.signIn("bob");
    await bobLaptop.account.unlock(bobRecovery);
    await mac.send(DM, "bob", "hello");
    await server.settle();

    // Alice's Mac sleeps (its gateway connection drops) while Bob removes his stolen laptop.
    mac.goOffline();
    await bobPc.account.removeDevice(bobLaptop.account.local!.deviceId, generateRecoveryKey(), server.approve("bob"));
    await server.settle();
    // The Mac wakes: the gateway reconnects and the store runs initialize() -> start() again.
    mac.goOnline();
    await mac.account.start();
    await server.settle();
    const secret = await mac.send(DM, "bob", "sent after Bob removed his laptop").catch(() => null);
    const laptopRead = secret ? await bobLaptop.read(secret, "alice") : null;
    expect({ refused: secret === null, laptopRead: laptopRead === "sent after Bob removed his laptop" ? laptopRead : null })
      .toEqual({ refused: true, laptopRead: null });
  });

  it("R2-9. after starting over elsewhere, an old computer keeps sending under the abandoned key, and contacts read it unwarned", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Stolen laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();
    // The laptop is stolen and the recovery key lost: Alice starts over on a new computer (with a
    // fresh Athion approval), which signs out every other session.
    const fresh = new Computer(server, "New computer");
    await fresh.signIn("alice");
    await fresh.account.startOver(generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await pc.account.acknowledge("alice");
    // She signs in on her Mac again. It can't check the new version, keeps its keys (by design)...
    await mac.signIn("alice");
    expect(mac.account.mode).toBe("ready");
    // ...and keeps sending with the key the account just abandoned, which the laptop holds.
    const secret = await mac.send(DM, "bob", "sent from the Mac after starting over").catch(() => null);
    const bobReads = secret ? await pc.read(secret, "alice") : null;
    const laptopReads = secret ? await laptop.read(secret, "bob") : null;
    expect({ sent: !!secret, bobWarned: pc.account.notices.has("alice"), bobReads, laptopReads })
      .toEqual({ sent: false, bobWarned: false, bobReads: null, laptopReads: null });
  });

  it("R2-7. 64 uploads by a contact who isn't set up (or their stolen session) make the whole conversation unreadable for the other side", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Alice's Mac");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    const bob = new App06(server, new IDBFactory(), "bob");
    await bob.start();
    const mine = await mac.send(DM, "bob", "what Alice wrote");
    const his = await bob.send(DM, "alice", "what Bob wrote");
    expect(await mac.read(mine, "bob")).toBe("what Alice wrote");

    const thief = server.apiFor("bob");
    for (let i = 0; i < 64; i++) await thief.setPublicKey(toWireKey((await newStoredKey()).publicKey));
    await server.settle();
    mac.account.clearCaches(); // or the next start, or Retry
    expect({ mine: await mac.read(mine, "bob"), his: await mac.read(his, "bob") })
      .toEqual({ mine: "what Alice wrote", his: "what Bob wrote" });
  });

  it("R2-8. one dm_key_share from a contact costs this much work, and nothing limits how often it comes", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "mallory");
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    // Mallory isn't set up and has 64 keys in her history (the most the app tries).
    const mallory = server.apiFor("mallory");
    for (let i = 0; i < 64; i++) await mallory.setPublicKey(toWireKey((await newStoredKey()).publicKey));
    await mac.send(DM, "mallory", "hi");
    await server.settle();
    // Sixteen shares (what the server keeps), each just under 64 KB, that open with none of the keys.
    for (let i = 0; i < 16; i++) await mallory.shareKeys(DM, toBase64(randomBytes(48 * 1024)));
    const started = performance.now();
    await mac.account.receiveShares(DM, "mallory");
    const ms = Math.round(performance.now() - started);
    console.log(`R2-8: one receiveShares took ${ms} ms (16 shares x ${mac.account.ring!.keys.length + 1} of Alice's keys x 65 of Mallory's)`);
    expect(ms).toBeLessThan(50);
  }, 120_000);
});
