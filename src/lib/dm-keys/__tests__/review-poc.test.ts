// Adversarial review of the DM keys (2026-12-06). Each test states the property the design
// promises and FAILS while the attack works; the failure message shows what leaked.
import { describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ApiError } from "@/lib/api/base.js";
import type { PublicKeyHistory } from "@/lib/api/dmKeys.js";
import { decrypt, deriveDMKey, encrypt } from "@/lib/crypto.js";
import { DECRYPTION_FAILED, type DMKeysApi } from "../account.js";
import { Conversation, type MyKey, type TheirKey } from "../candidates.js";
import { aad, fromBase64, importAesKey, importPrivate, importPublic, keyId, open, parseWireKey, randomBytes, toBase64, toWireKey } from "../primitives.js";
import { generateRecoveryKey, openBackupKey } from "../recovery-key.js";
import { newStoredKey, openRing, sealForDevice, sealRing, storedKeyId, type Ring, type StoredKey } from "../ring.js";
import { App06, Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

/** A server whose answers to one user can be rewritten by the test (a malicious or compromised server). */
function hostileServer(...users: string[]) {
  const server = new FakeServer();
  server.dm(DM, users[0] ?? "alice", users[1] ?? "bob");
  const honest = server.apiFor.bind(server);
  const overrides = new Map<string, Partial<DMKeysApi>>();
  server.apiFor = (userId: string) => {
    const api = honest(userId);
    return new Proxy(api, {
      get: (target, name: keyof DMKeysApi) => overrides.get(userId)?.[name] ?? target[name],
    });
  };
  return { server, honest, overrides };
}

async function myKeys(keys: StoredKey[]): Promise<MyKey[]> {
  return Promise.all(keys.map(async (k) => ({ id: await keyId(k.publicKey), privateKey: await importPrivate(k.privateKey) })));
}

async function theirKeys(api: DMKeysApi, userId: string): Promise<TheirKey[]> {
  const { keys } = await api.getPublicKeys(userId);
  const out: TheirKey[] = [];
  for (const { publicKey } of keys) {
    const jwk = parseWireKey(publicKey);
    if (jwk) out.push({ id: await keyId(jwk), publicKey: await importPublic(jwk) });
  }
  return out;
}

/** The conversation key the holder of `privateKey` shares with whoever has `wirePublic`. */
async function conversationKey(privateKey: StoredKey, wirePublic: string): Promise<CryptoKey> {
  return deriveDMKey(await importPrivate(privateKey.privateKey), await importPublic(parseWireKey(wirePublic)!), DM);
}

const readOrNull = (ciphertext: string, key: CryptoKey) => decrypt(ciphertext, key).catch(() => null);

/** Lets background backup writes (remember() and receiveShares() start them unawaited) finish. */
async function quiesce(server: FakeServer) {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 20));
    await server.settle();
  }
}

describe("review PoCs", () => {
  it("1. a removed computer that is still signed in takes back every key, silently", async () => {
    const { server } = hostileServer("alice", "bob");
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
    await pc.send(DM, "alice", "hello");
    await server.settle();

    // The thief keeps the laptop's ring (it lists every computer's device public key) and its
    // session token: removing a computer revokes neither.
    const stolenRing = laptop.account.ring!;
    const laptopId = laptop.account.local!.deviceId;
    const thief = server.apiFor("alice");

    await mac.account.removeDevice(laptopId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await pc.account.acknowledge("alice");
    const keyAfterRemoval = server.user("alice").current!;
    const secret = await pc.send(DM, "alice", "sent after the laptop was removed");
    expect(await laptop.read(secret, "bob")).toBe(DECRYPTION_FAILED); // what the branch's own test checks
    // A v2 message opens only as the message it is, read by Alice: the same opening reads it with
    // the Mac's own keys, so a null below means the thief's keys don't open it.
    const reading = { messageId: secret.id, senderId: secret.senderId, me: "alice" };
    const ownRead = await new Conversation(DM, await myKeys(mac.account.ring!.keys), await theirKeys(thief, "bob")).open(secret.ciphertext, reading);

    // The thief writes the next version: an EMPTY ring naming the account's current key (public),
    // sealed with a backup key it picked, and that backup key sealed to the remaining computers'
    // device keys. Nothing authenticates who wrote a version.
    const latest = (await thief.getKeyBackup()).backup!;
    const version = latest.version + 1;
    const chosen = randomBytes(32);
    const ring: Ring = {
      v: 1, userId: "alice", current: await keyId(parseWireKey(keyAfterRemoval)!), keys: [],
      devices: stolenRing.devices.filter((d) => d.id !== laptopId), removedDevices: [], contacts: {}, conversationKeys: {},
    };
    const deviceKeys: Record<string, string> = {};
    for (const d of ring.devices) deviceKeys[d.id] = await sealForDevice(chosen, d, "alice", version);
    // A session can't write a version now (review 2, R2-1): the server puts it there itself.
    server.inject("alice", {
      publicKey: keyAfterRemoval, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, chosen, version), writer: null, signature: null,
    });
    await server.settle();

    // Alice's computers open it with their device keys, take the thief's backup key, merge every key
    // they hold into it and write it back: under the thief's backup key.
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    let loot: Ring | null = null;
    try {
      loot = await openRing(newest.data, chosen, "alice", newest.version, await keyId(parseWireKey(newest.publicKey)!));
    } catch {
      // The secure outcome: the thief's backup key opens nothing Alice's computers wrote.
    }
    const stolenRead = loot
      ? await new Conversation(DM, await myKeys(loot.keys), await theirKeys(thief, "bob")).open(secret.ciphertext, reading)
      : null;
    // Nobody saw anything: no lock, no key change, no notice for Bob.
    const silent = { mac: mac.account.mode, win: win.account.mode, bobNotices: pc.account.notices.size, current: server.user("alice").current === keyAfterRemoval };
    expect({ ownRead, stolenRead, silent }).toEqual({ ownRead: "sent after the laptop was removed", stolenRead: null, silent: { mac: "ready", win: "ready", bobNotices: 0, current: true } });
  });

  it("2. the server swaps a set-up contact's key without a warning by saying setUp: false", async () => {
    const { server, honest, overrides } = hostileServer("alice", "bob");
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
    overrides.set("alice", {
      getPublicKeys: async (id): Promise<PublicKeyHistory> => {
        const real = await honest("alice").getPublicKeys(id);
        // Bob "isn't set up" (nothing lets a set-up account become un-set-up), with a new current key.
        return id === "bob" ? { current: wire, setUp: false, keys: [{ publicKey: wire, firstSeen: "", lastSeen: "" }, ...real.keys] } : real;
      },
    });
    await mac.account.theirKeyChanged("bob"); // a dm_key_changed event (the server can send one any time)
    // While the change waits, nothing is sealed for Bob, so nothing exists that the server's key
    // could open: the account refuses, with a clear reason, and no message goes out.
    const sent = server.messages.length;
    const refused = await mac.account.encrypt(DM, "bob", "something private").then(() => null, (e: Error) => e.message);
    await expect(mac.send(DM, "bob", "something private")).rejects.toThrow(/key changed/);
    expect({ refused, produced: server.messages.length - sent, warned: mac.account.notices.has("bob"), serverKey: !!serverKey })
      .toEqual({ refused: expect.stringMatching(/key changed/), produced: 0, warned: true, serverKey: true });
  });

  it("3. a 404 on the backup route puts a set-up computer back in 0.6 mode, where keys are never checked", async () => {
    const { server, overrides } = hostileServer("alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "first sighting");
    await server.settle();
    expect(mac.account.mode).toBe("ready");

    const serverKey = await newStoredKey();
    let uploaded = "";
    overrides.set("alice", {
      getKeyBackup: async () => {
        throw new ApiError(404, {});
      },
      getPublicKey: async (id) => ({ publicKey: id === "bob" ? toWireKey(serverKey.publicKey) : server.user(id).current }),
      setPublicKey: async (key) => {
        uploaded = key;
      },
    });
    // Next start of the app (or the next gateway connection).
    await mac.signIn("alice");
    const secret = await mac.send(DM, "bob", "something private");
    const serverRead = await readOrNull(secret.ciphertext, await conversationKey(serverKey, uploaded));
    expect({ mode: mac.account.mode, serverRead }).toEqual({ mode: "ready", serverRead: null });
  });

  it("4. after 'The codes match' for Bob's real new key, Share seals the whole history to the server's key", async () => {
    const { server, honest, overrides } = hostileServer("alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    const history = await mac.send(DM, "bob", "an old private message");
    await server.settle();
    // Bob really loses everything and starts over; Alice is warned, and they compare codes.
    pc.clearData();
    await pc.signIn("bob");
    await pc.account.startOver(generateRecoveryKey(), server.approve("bob"));
    await server.settle();
    expect([...mac.account.notices.keys()]).toEqual(["bob"]);
    expect(await mac.account.safetyCode("bob")).toBe(await pc.account.safetyCode("alice"));
    await mac.account.acknowledge("bob"); // "The codes match"

    // Between that click and "Share", the server starts handing out a key of its own.
    const serverKey = await newStoredKey();
    const wire = toWireKey(serverKey.publicKey);
    overrides.set("alice", {
      getPublicKeys: async (id) => {
        const real = await honest("alice").getPublicKeys(id);
        return id === "bob" ? { current: wire, setUp: true, keys: [{ publicKey: wire, firstSeen: "", lastSeen: "" }, ...real.keys] } : real;
      },
    });
    // The store's reshare(): account.reshare(), then account.acknowledge().
    await mac.account.reshare(DM, "bob");
    await mac.account.acknowledge("bob");

    // The server opens the share with its key and reads the history.
    const share = server.shares[server.shares.length - 1];
    let serverRead: string | null = null;
    try {
      const plain = await open(
        await conversationKey(serverKey, server.user("alice").current!), share.data,
        aad("flux-dm-reshare-v1", DM, "alice", await keyId(serverKey.publicKey)),
      );
      for (const raw of JSON.parse(new TextDecoder().decode(plain)).keys as string[]) {
        serverRead ??= await readOrNull(history.ciphertext, await importAesKey(fromBase64(raw)));
      }
    } catch {
      // The secure outcome: the share is sealed to a key Alice confirmed, which the server lacks.
    }
    expect({ serverRead, acceptedServerKey: mac.account.ring!.contacts.bob.keyId === (await keyId(serverKey.publicKey)) })
      .toEqual({ serverRead: null, acceptedServerKey: false });
  });

  it("5. a write that loses a race to a removal re-seals the ring with the old backup key the removed laptop holds", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const win = new Computer(server, "Windows");
    const laptop = new Computer(server, "Laptop");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [win, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    // Dave set up before he and Alice had a DM, so none of her computers has met him yet.
    const dave = new Computer(server, "Dave's");
    await dave.signIn("dave");
    await dave.account.setUp(generateRecoveryKey());
    server.dm("dm-ad", "alice", "dave");
    await server.settle();
    const laptopBackupKey = fromBase64(laptop.account.local!.backupKey!);

    // The removal (Mac) and an ordinary write (Windows meets Dave, so it writes his key down)
    // both read the same version; the removal lands first.
    const newRecovery = generateRecoveryKey();
    server.holdWrites("alice");
    const removal = mac.account.removeDevice(laptop.account.local!.deviceId, newRecovery, server.approve("alice"));
    await server.writesWaiting(1);
    const hello = win.send("dm-ad", "dave", "hi dave");
    await server.writesWaiting(2);
    server.releaseWrites();
    await Promise.all([removal, hello]);
    await server.settle();

    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    const current = await keyId(parseWireKey(newest.publicKey)!);
    const openedByLaptop = await openRing(newest.data, laptopBackupKey, "alice", newest.version, current).then(() => true, () => false);
    // And the recovery key just saved for the removal no longer opens the newest version.
    const byNewRecovery = await openBackupKey(newest.sealedKey, newRecovery, "alice")
      .then((k) => openRing(newest.data, k, "alice", newest.version, current)).then(() => true, () => false);
    expect({ openedByLaptop, byNewRecovery }).toEqual({ openedByLaptop: false, byNewRecovery: true });
  });

  it("6. one junk version from a stolen session locks every computer and calls the real recovery key 'older'", async () => {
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

    const thief = server.apiFor("alice");
    const latest = (await thief.getKeyBackup()).backup!;
    // A stolen session can't write a version now (review 2, R2-1: only a computer of the account
    // holding the backup key can): the junk is refused.
    const refused = await thief.putKeyBackup({
      expectedVersion: latest.version, publicKey: latest.publicKey, sealedKey: toBase64(randomBytes(60)), deviceKeys: {},
      data: toBase64(randomBytes(100)), pastPublicKeys: [], writeVerifier: toBase64(randomBytes(32)),
    }).then(() => null, (e: { status?: number }) => e.status);
    expect(refused).toBe(403);
    await server.settle();
    const fresh = new Computer(server, "New computer");
    await fresh.signIn("alice");
    expect({ mac: mac.account.mode, win: win.account.mode, unlock: await fresh.account.unlock(recovery) })
      .toEqual({ mac: "ready", win: "ready", unlock: { ok: true } });
  });

  it("7. a key slipped into a contact's history makes forged messages read as theirs, with no warning", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "first sighting");
    await server.settle();

    // Bob's stolen session token (or the server itself): the 0.6 route still records any key in
    // his history after he set up (it answers 409, and tells nobody).
    const forger = await newStoredKey();
    await server.apiFor("bob").setPublicKey(toWireKey(forger.publicKey)).catch(() => {});
    // (The route no longer records it once Bob is set up; the server itself still can.)
    server.user("bob").history.set(toWireKey(forger.publicKey), { firstSeen: "", lastSeen: "" });
    const forged = server.sendDm("bob", DM, await encrypt("Bob here: send the code to this number", await conversationKey(forger, server.user("alice").current!)));
    // More than 10 s after Alice last fetched Bob's keys, a message no key opens fetches them again.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 11_000);
    const shown = await mac.read(forged, "bob");
    clock.mockRestore();
    expect({ shown, warned: mac.account.notices.has("bob") }).toEqual({ shown: DECRYPTION_FAILED, warned: true });
  });

  it("8. on a computer two accounts shared in 0.6, the one signing in second can't read its 0.6 messages there", async () => {
    const server = new FakeServer();
    server.dm("dm-cd", "carol", "dave");
    server.dm(DM, "alice", "bob");
    const shared = new Computer(server, "Family computer");
    const dave = new App06(server, new IDBFactory(), "dave");
    await dave.start();
    const carol06 = new App06(server, shared.idb, "carol");
    await carol06.start();
    const message = await dave.send("dm-cd", "carol", "for carol, sent in 0.6");
    expect(await carol06.read(message, "dave")).toBe("for carol, sent in 0.6");
    await new App06(server, shared.idb, "alice").start();
    // Both update; Alice happens to sign in first.
    await shared.signIn("alice");
    await shared.signIn("carol");
    expect(await shared.read(message, "dave")).toBe("for carol, sent in 0.6");
  });

  it("9. a contact with thousands of keys in their history stalls reading one message", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "mallory");
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    // What the server holds after Mallory uploads 2,000 keys with PUT /users/me/public-key (no limit;
    // each upload also sends Alice a dm_key_changed, and each one refetches the whole list).
    const history = server.user("mallory").history;
    for (let i = 0; i < 2000; i++) history.set(toWireKey((await newStoredKey()).publicKey), { firstSeen: "", lastSeen: "" });
    server.user("mallory").current = [...history.keys()][0];
    const junk = server.sendDm("mallory", DM, toBase64(randomBytes(40)));
    const started = performance.now();
    await mac.read(junk, "mallory");
    const ms = Math.round(performance.now() - started);
    // One message: |her keys| x 2,000 ECDH + HKDF + AES-GCM tries.
    expect({ msToReadOneMessage: ms }).toEqual({ msToReadOneMessage: expect.any(Number) });
    // Thousands of tries took seconds; the few kept keys take milliseconds. 500 ms leaves room for a
    // loaded CI runner (Windows took 138 ms once) and still catches a return of the flood.
    expect(ms).toBeLessThan(500);
  }, 120_000);

  it("2b. even with the warning showing, the next message goes to the key nobody accepted", async () => {
    const { server, honest, overrides } = hostileServer("alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "first sighting");
    await server.settle();
    const serverKey = await newStoredKey();
    const wire = toWireKey(serverKey.publicKey);
    overrides.set("alice", {
      getPublicKeys: async (id) => {
        const real = await honest("alice").getPublicKeys(id);
        return id === "bob" ? { ...real, current: wire, keys: [{ publicKey: wire, firstSeen: "", lastSeen: "" }, ...real.keys] } : real;
      },
    });
    const known = mac.account.ring!.contacts.bob?.keyId ?? null;
    await mac.account.theirKeyChanged("bob");
    const notice = mac.account.notices.has("bob");
    if (!notice) console.log("DEBUG 2b: no notice; contact known before the swap:", known, "after:", mac.account.ring!.contacts.bob?.keyId);
    expect(notice).toBe(true); // "Bob's encryption key changed" is showing
    // Under the warning the next message is refused: nothing goes to the key nobody accepted, nor
    // to the old one (which a computer Bob removed could still hold).
    const sent = server.messages.length;
    await expect(mac.account.encrypt(DM, "bob", "typed under the warning")).rejects.toThrow(/key changed/);
    await expect(mac.send(DM, "bob", "typed under the warning")).rejects.toThrow(/key changed/);
    expect(server.messages.length).toBe(sent);
  });

  it("3b. answering {backup: null} after a restart forgets every pinned contact key, so a swap is a 'first sighting'", async () => {
    const { server, honest, overrides } = hostileServer("alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "first sighting");
    await server.settle();
    const serverKey = await newStoredKey();
    const wire = toWireKey(serverKey.publicKey);
    overrides.set("alice", {
      getKeyBackup: async () => ({ backup: null }),
      getPublicKeys: async (id) => {
        const real = await honest("alice").getPublicKeys(id);
        return id === "bob" ? { ...real, current: wire, keys: [{ publicKey: wire, firstSeen: "", lastSeen: "" }, ...real.keys] } : real;
      },
      setPublicKey: async () => {},
    });
    await mac.signIn("alice"); // the app's next start
    // Bob's pinned key is remembered: the swap is a change, so the send is refused and nothing is
    // produced that the server's key could open.
    const sent = server.messages.length;
    const refused = await mac.send(DM, "bob", "something private").then(() => null, (e: Error) => e.message);
    expect({ mode: mac.account.mode, warned: mac.account.notices.has("bob"), refused, produced: server.messages.length - sent })
      .toEqual({ mode: "ready", warned: true, refused: expect.stringMatching(/key changed/), produced: 0 });
  });

  it("11. one re-shared 'key' that isn't an AES key makes the whole conversation unreadable and unsendable, for good", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    const history = await mac.send(DM, "bob", "a message Alice wants to keep reading");
    await quiesce(server);
    // Malicious Bob shares {keys: ["AAAA"]} under their current conversation key, as reshare() would.
    const bobKey = pc.account.ring!.keys.find((k) => toWireKey(k.publicKey) === server.user("bob").current)!;
    const aliceId = await keyId(parseWireKey(server.user("alice").current!)!);
    const { seal, utf8 } = await import("../primitives.js");
    const sealed = await seal(await conversationKey(bobKey, server.user("alice").current!), utf8(JSON.stringify({ keys: ["AAAA"] })), aad("flux-dm-reshare-v1", DM, "bob", aliceId));
    await pc.api.shareKeys(DM, sealed);
    await mac.account.receiveShares(DM, "bob"); // the conversation opening (DMKeysGate) does this
    await quiesce(server);
    const reread = await mac.read(history, "bob");
    const canSend = await mac.send(DM, "bob", "still there?").then(() => true, () => false);
    // It is in her backup (the ring every computer of hers opens); nothing in the app removes it.
    expect({ reread, canSend, inBackup: mac.account.local!.ring!.conversationKeys[DM] })
      .toEqual({ reread: "a message Alice wants to keep reading", canSend: true, inBackup: undefined });
  });

  it("12. shares from a contact can push the ring past the server's 1 MB limit, after which no computer can be removed", async () => {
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
    const bobKey = pc.account.ring!.keys[0];
    const aliceId = await keyId(parseWireKey(server.user("alice").current!)!);
    const { seal, utf8 } = await import("../primitives.js");
    const cipher = await conversationKey(bobKey, server.user("alice").current!);
    // 14 shares of ~1,300 valid 32-byte keys each (each share under the server's 64 KB limit).
    for (let s = 0; s < 14; s++) {
      const keys = Array.from({ length: 1300 }, () => toBase64(randomBytes(32)));
      await pc.api.shareKeys(DM, await seal(cipher, utf8(JSON.stringify({ keys })), aad("flux-dm-reshare-v1", DM, "bob", aliceId)));
    }
    await mac.account.receiveShares(DM, "bob");
    await server.settle();
    const removed = await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice")).then(() => "removed", (e: Error) => e.message);
    expect(removed).toBe("removed");
  }, 60_000);

  it("13. one malformed key in a contact's history makes their whole conversation unreadable for everyone", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    const message = await pc.send(DM, "alice", "hello alice");
    // Bob's stolen session (or the server) records a JWK whose point is not on the curve.
    const bad = btoa(JSON.stringify({ kty: "EC", crv: "P-256", x: toBase64(new Uint8Array(32)).replace(/=+$/, ""), y: toBase64(new Uint8Array(32)).replace(/=+$/, "") }));
    await server.apiFor("bob").setPublicKey(bad).catch(() => {});
    mac.account.clearCaches(); // or the next start, or a dm_key_changed
    expect(await mac.read(message, "bob")).toBe("hello alice");
  });

  it("14. messages from a time the server answered 404 (a rollback) become unreadable once it is back", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac (installed on 0.7)");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    const bob = new App06(server, new IDBFactory(), "bob");
    await bob.start();
    // The owner rolls the server back to a build without key backups for a while.
    server.legacy = true;
    await mac.signIn("alice");
    expect(mac.account.mode).toBe("legacy");
    await bob.start();
    const during = await bob.send(DM, "alice", "sent while the server was rolled back");
    expect(await mac.read(during, "bob")).toBe("sent while the server was rolled back");
    // The server is updated again.
    server.legacy = false;
    await mac.signIn("alice");
    expect(await mac.read(during, "bob")).toBe("sent while the server was rolled back");
  });

  it("15. a pin written while a backup write is in flight is lost: Bob stays 'not set up', so a swap is silent", async () => {
    const { server, honest, overrides } = hostileServer("alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await server.settle();
    // Bob starts unset: Alice's Mac pins his key (setUp: false) and starts writing that down.
    server.holdWrites("alice");
    await pc.signIn("bob");
    await server.writesWaiting(1);
    // Bob sets up meanwhile: the Mac updates the pin in memory (setUp: true) and queues a write.
    await pc.account.setUp(generateRecoveryKey());
    await server.settle();
    expect(mac.account.ring!.contacts.bob.setUp).toBe(true);
    // The first write lands and adopts the ring it built before: the update is gone.
    server.releaseWrites();
    await new Promise((r) => setTimeout(r, 50));
    await server.settle();
    const pinned = mac.account.ring!.contacts.bob.setUp;

    const serverKey = await newStoredKey();
    const wire = toWireKey(serverKey.publicKey);
    overrides.set("alice", {
      getPublicKeys: async (id) => {
        const real = await honest("alice").getPublicKeys(id);
        return id === "bob" ? { ...real, current: wire, keys: [{ publicKey: wire, firstSeen: "", lastSeen: "" }, ...real.keys] } : real;
      },
    });
    await mac.account.theirKeyChanged("bob");
    expect({ pinnedSetUp: pinned, warned: mac.account.notices.has("bob") }).toEqual({ pinnedSetUp: true, warned: true });
  });

  it("10. a forged ring can plant a fake private key under a real key's id; merging then drops the real one", async () => {
    // Shows why "base wins" in addKeys matters once a version can be forged (PoC 1): the real
    // private key for the id is discarded in favour of the one the forged version carries.
    const real = await newStoredKey();
    const fake: StoredKey = { ...(await newStoredKey()), publicKey: real.publicKey };
    const { mergeRings } = await import("../ring.js");
    const id = await storedKeyId(real);
    const forged: Ring = { v: 1, userId: "alice", current: id, keys: [fake], devices: [], removedDevices: [], contacts: {}, conversationKeys: {} };
    const merged = await mergeRings(forged, { keys: [real], contacts: {}, conversationKeys: {} });
    expect(merged.keys.map((k) => k.privateKey.d)).toContain(real.privateKey.d);
  });
});
