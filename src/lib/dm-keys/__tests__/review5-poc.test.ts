// Fifth review of the DM keys (2026-12-07, 723d472). Each test states what the design promises
// (docs/E2EE.md) and FAILS while the problem is there; the failure message shows what leaked or
// what was lost. Nothing here changes the implementation.
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import type { DMMessage } from "@/types/shared.js";
import { decryptV2, deriveDMKey, messageHeader } from "@/lib/crypto.js";
import type { PublicKeyHistory } from "@/lib/api/dmKeys.js";
import type { DMKeysApi } from "../account.js";
import { fromBase64, importPrivate, importPublic, keyId, parseWireKey, toWireKey } from "../primitives.js";
import { generateRecoveryKey } from "../recovery-key.js";
import { newStoredKey, openRing, sealForDevice, sealRing, type Ring, type StoredKey } from "../ring.js";
import { signVersion, writeFields } from "../versions.js";
import { App06, Computer, link } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

/** The ring's current key pair: what a computer of the account holds and sends with. */
async function currentKey(ring: Ring): Promise<StoredKey> {
  for (const k of ring.keys) if ((await keyId(k.publicKey)) === ring.current) return k;
  throw new Error("the ring has no current key");
}

/** What the holder of `key` (one of Alice's keys) reads of Alice's v2 `message` to Bob. */
async function readWith(server: FakeServer, key: StoredKey, message: DMMessage): Promise<string | null> {
  const bob = parseWireKey(server.user("bob").current!)!;
  const pair = await deriveDMKey(await importPrivate(key.privateKey), await importPublic(bob), message.dmChannelId);
  return decryptV2(message.ciphertext, pair, { dmChannelId: message.dmChannelId, senderId: message.senderId }).catch(() => null);
}

/**
 * A server that answers `getPublicKeys` as `lie` says (given the asker, the person asked about and
 * the honest answer) and every other route honestly.
 */
function lyingAboutKeys(server: FakeServer, lie: (asker: string, id: string, real: PublicKeyHistory) => PublicKeyHistory): void {
  const honest = server.apiFor.bind(server);
  server.apiFor = (userId: string) => {
    const api = honest(userId);
    return new Proxy(api, {
      get: (target, name: keyof DMKeysApi) => name !== "getPublicKeys"
        ? target[name]
        : async (id: string) => {
          const real = await target.getPublicKeys(id);
          return id === userId ? real : lie(userId, id, real);
        },
    });
  };
}

/**
 * One ordinary version the stolen laptop writes through its own session, by every rule the honest
 * server holds it to (keys.rs put_backup): the same account key and backup key, the backup key
 * sealed for every computer the latest version seals it for, signed by the laptop, showing the
 * write key. Only the sealed ring, which the server can't read, is the thief's: `ring`.
 */
async function ordinaryWrite(laptop: Computer, ring: Ring): Promise<void> {
  const api: DMKeysApi = laptop.api;
  const local = laptop.account.local!;
  const backupKey = fromBase64(local.backupKey!);
  const latest = (await api.getKeyBackup()).backup!;
  const version = latest.version + 1;
  const deviceKeys: Record<string, string> = {};
  for (const d of laptop.account.ring!.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
  const content = { publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version) };
  await api.putKeyBackup({
    expectedVersion: latest.version, ...content, pastPublicKeys: [], writer: local.deviceId,
    signature: await signVersion({ userId: "alice", version, writer: local.deviceId, ...content }, local.signingKey.privateKey),
    ...(await writeFields(backupKey, backupKey, "alice")),
  });
  await laptop.server.settle();
}

describe("review 5 PoCs", () => {
  it("R5-1. one ordinary write from a laptop about to be removed lists Alice's PC as removed: her Mac drops the PC for good, can no longer write, and removing the laptop locks the PC out", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const laptop = new Computer(server, "Stolen laptop");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [pc, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await mac.signIn("alice");
    mac.account.dismissJoined();
    const pcId = pc.account.local!.deviceId;
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Mac", "PC", "Stolen laptop"]);

    // The laptop is stolen. The thief writes one ordinary version, which the honest server takes
    // (it is sealed for the PC as before; the server can't read the ring). Its ring says the PC was
    // removed. No removal happened: a removal comes only with an approved key change.
    const ring = laptop.account.ring!;
    await ordinaryWrite(laptop, { ...ring, devices: ring.devices.filter((d) => d.id !== pcId), removedDevices: [...ring.removedDevices, pcId] });
    await mac.signIn("alice");

    const macSees = {
      alert: mac.account.alert,
      computers: (await mac.account.devices()).map((d) => d.name).sort(),
      // An ordinary write of the Mac's (Settings > Privacy > Make a new one).
      newRecoveryKey: await mac.account.replaceRecoveryKey(generateRecoveryKey()).then(() => "made", (e: Error) => e.message),
    };
    // Alice removes the stolen laptop, as she should: a fresh approval, a new recovery key.
    const newRecovery = generateRecoveryKey();
    const removal = await mac.account.removeDevice(laptop.account.local!.deviceId, newRecovery, server.approve("alice"))
      .then(() => "removed", (e: Error) => e.message);
    await server.settle();
    await pc.signIn("alice");
    const pcAfterRemoval = pc.account.mode;
    // On the PC, she enters the new recovery key, as the locked PC asks.
    const pcUnlock = pcAfterRemoval === "locked"
      ? await pc.account.unlock(newRecovery).then((r) => (r.ok ? "ok" : r.reason), (e: Error) => e.message)
      : "not asked";

    expect({ ...macSees, removal, pcAfterRemoval, pcUnlock }).toEqual({
      alert: macSees.alert,
      computers: ["Mac", "PC", "Stolen laptop"],
      newRecoveryKey: "made",
      removal: "removed",
      pcAfterRemoval: "ready",
      pcUnlock: "not asked",
    });
  });

  it("R5-3. after flux.db is restored from before a removal, a computer that missed the removal stays 'behind' once the Mac put its version back: it seals with the removed laptop's key, and its Put mine back makes that key the account's again", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const laptop = new Computer(server, "Stolen laptop");
    const bobPc = new Computer(server, "Bob's PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [pc, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await bobPc.signIn("bob");
    await bobPc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    await bobPc.send(DM, "alice", "hi back");
    await server.settle();
    // The nightly backup of flux.db is taken here.
    const alice = server.user("alice");
    const snapshot = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };

    // During the day the PC meets two people (each kept in a new version), then sleeps.
    for (const name of ["carol", "dave"]) {
      server.dm(`dm-a-${name}`, "alice", name);
      await new Computer(server, name).signIn(name);
      await pc.account.safetyCodeFor(name);
      await server.settle();
    }
    pc.goOffline();
    // The laptop is stolen; it holds the account key of now.
    const old = await currentKey(laptop.account.ring!);
    // Alice removes it from her Mac. Bob accepts her new key.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    expect(await bobPc.account.acknowledge("alice")).toBe(true);

    // The disk dies and last night's flux.db is restored. The Mac puts its version back, as its
    // alert asks (it removes the laptop again, with a fresh approval).
    Object.assign(alice, snapshot);
    alice.removedDevices.clear();
    await mac.signIn("alice");
    await mac.account.restoreServer(server.approve("alice"));
    await server.settle();
    expect(mac.account.alert).toBeNull();
    // Bob writes to Alice's new key; her Mac reads it.
    const afterRemoval = await bobPc.send(DM, "alice", "sent after the removal");
    expect(await mac.read(afterRemoval, "bob")).toBe("sent after the removal");

    // The PC wakes up. The server's copy is now the Mac's, newer than anything the PC has seen,
    // but its number is lower than the PC's last version.
    await pc.signIn("alice");
    const pcAlert = pc.account.alert;
    const sent = await pc.send(DM, "bob", "the door code is 4471").catch(() => null);
    const stolenRead = sent ? await readWith(server, old, sent) : null;
    // Its alert offers Put mine back, which asks for an approval to start over to the PC's key.
    const offer = await pc.account.restoreChange();
    const putBack = await pc.account.restoreServer(server.approve("alice")).then(() => "put back", (e: Error) => e.message);
    await server.settle();
    await mac.signIn("alice");
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    const laptopOpensBackup = await openRing(newest.data, fromBase64(laptop.account.local!.backupKey!), "alice", newest.version,
      await keyId(parseWireKey(newest.publicKey)!)).then(() => true, () => false);
    // What the Mac read before, and what Bob sends now.
    const macRereads = await mac.read(afterRemoval, "bob");
    const macSeesBob = await mac.read(await bobPc.send(DM, "alice", "all good here"), "bob");

    expect({ pcAlert, stolenRead, offerPutsBackOldKey: offer?.keyId === (await keyId(old.publicKey)), putBack, laptopOpensBackup, macRereads, macSeesBob })
      .toEqual({
        pcAlert, stolenRead: null, offerPutsBackOldKey: false, putBack, laptopOpensBackup: false,
        macRereads: "sent after the removal", macSeesBob: "all good here",
      });
  });

  it("R5-4. after flux.db is restored from before Alice made a new recovery key, Put mine back is refused, and her computers can't write: not even to remove a stolen laptop", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await mac.signIn("alice");
    // The nightly backup of flux.db is taken here.
    const alice = server.user("alice");
    const snapshot = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };
    // Alice makes a new recovery key (Settings, Privacy): a new backup key, the same account key.
    await mac.account.replaceRecoveryKey(generateRecoveryKey());
    await server.settle();

    // The disk dies and last night's flux.db is restored.
    Object.assign(alice, snapshot);
    await mac.signIn("alice");
    const alert = mac.account.alert;
    // Put mine back, as the alert offers (no approval: the account key is the same).
    const offer = await mac.account.restoreChange();
    const putBack = await mac.account.restoreServer(offer ? server.approve("alice") : undefined).then(() => "put back", (e: Error) => e.message);
    // Then the laptop is stolen, and she removes it.
    const removal = await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"))
      .then(() => "removed", (e: Error) => e.message);
    expect({ alert, putBack, removal }).toEqual({ alert: "server-behind", putBack: "put back", removal: "removed" });
  });

  it("R5-5. after flux.db is restored from before Alice set up, her set-up computers say nothing, offer no way back, and can't write: not even to remove a stolen laptop", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    await mac.signIn("alice");
    // The nightly backup of flux.db is taken here, the night before Alice set up.
    const alice = server.user("alice");
    const snapshot = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };
    const recovery = generateRecoveryKey();
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await mac.signIn("alice");

    // The disk dies and last night's flux.db is restored.
    Object.assign(alice, snapshot);
    await mac.signIn("alice");
    const seen = { mode: mac.account.mode, alert: mac.account.alert };
    const offer = await mac.account.restoreChange().catch(() => null);
    const putBack = await mac.account.restoreServer(offer ? server.approve("alice") : undefined).then(() => "put back", (e: Error) => e.message);
    const removal = await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"))
      .then(() => "removed", (e: Error) => e.message);
    expect({ ...seen, putBack, removal }).toEqual({ mode: "ready", alert: "server-behind", putBack: "put back", removal: "removed" });
  });

  it("R5-6. a server that tells each of two set-up people the other never set up keeps both on v1, so no message says either set up: it swaps Bob's key with no warning, and Alice's next message is sealed to its key (R4-6 again)", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    let swapped: string | null = null;
    // To each of them, the other isn't set up; to Alice, once it chooses, Bob's key is the server's.
    lyingAboutKeys(server, (asker, id, real) => (asker === "alice" && id === "bob" && swapped
      ? { current: swapped, setUp: false, keys: [{ publicKey: swapped }, ...real.keys] }
      : { ...real, setUp: false }));
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    // They talk, and each app reads what the other sends, as the app does as messages arrive.
    expect(await pc.read(await mac.send(DM, "bob", "hi"), "alice")).toBe("hi");
    expect(await mac.read(await pc.send(DM, "alice", "hi back"), "bob")).toBe("hi back");
    await server.settle();

    // Weeks later the server hands Alice its own key as Bob's.
    const evil = await newStoredKey();
    swapped = toWireKey(evil.publicKey);
    await mac.account.theirKeyChanged("bob");
    const sent = await mac.send(DM, "bob", "the door code is 4471").catch(() => null);
    const header = sent ? messageHeader(sent.ciphertext) : null;
    const sealedToServer = header?.to === (await keyId(evil.publicKey)) || (!!sent && !header);
    expect({ warned: mac.account.notices.has("bob"), sealedToServer }).toEqual({ warned: true, sealedToServer: false });
  });

  it("R5-7. a server that swaps Bob's key just after he sets up, before Alice reads a message of his saying so, gets its own key pinned as his set-up key by that very message: she goes on sealing to it, unwarned", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    let swapped: string | null = null;
    // To Alice only: Bob isn't set up and, once it chooses, his key is the server's. Bob hears the truth.
    lyingAboutKeys(server, (asker, id, real) => (asker !== "alice" || id !== "bob"
      ? real
      : swapped ? { current: swapped, setUp: false, keys: [{ publicKey: swapped }, ...real.keys] } : { ...real, setUp: false }));
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    // They meet before Bob sets up, and talk.
    expect(await pc.read(await mac.send(DM, "bob", "hi"), "alice")).toBe("hi");
    expect(await mac.read(await pc.send(DM, "alice", "hi back"), "bob")).toBe("hi back");

    // Bob sets up. Before he writes again, the server hands Alice its own key as his.
    await pc.account.setUp(generateRecoveryKey());
    await server.settle();
    const evil = await newStoredKey();
    swapped = toWireKey(evil.publicKey);
    await mac.account.theirKeyChanged("bob");
    // Bob's next message says he set up, sealed with his own key; Alice's app reads it as it arrives.
    const fromBob = await pc.send(DM, "alice", "I saved my recovery key");
    expect(messageHeader(fromBob.ciphertext)?.setUp).toBe(true);
    expect(await mac.read(fromBob, "bob")).toBe("I saved my recovery key");

    const sent = await mac.send(DM, "bob", "the door code is 4471").catch(() => null);
    const header = sent ? messageHeader(sent.ciphertext) : null;
    const sealedToServer = header?.to === (await keyId(evil.publicKey)) || (!!sent && !header);
    expect({ warned: mac.account.notices.has("bob"), sealedToServer }).toEqual({ warned: true, sealedToServer: false });
  });

  it("R5-8. after Alice removes a lost laptop, everything her 0.6 contact sends until his app restarts is hidden on her computers for good: 0.6 keeps the key it fetched, and her apps hide messages to a replaced key", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Lost laptop");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await mac.signIn("alice");
    // Bob hasn't updated yet: his 0.6.1 app, started this morning.
    const bob = new App06(server, new IDBFactory(), "bob");
    await bob.start();
    expect(await mac.read(await bob.send(DM, "alice", "lunch at noon?"), "bob")).toBe("lunch at noon?");

    // Alice loses her laptop and removes it, as she should.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    // Bob's app is still running, as desktop apps are for days.
    const later = await bob.send(DM, "alice", "running 10 minutes late");
    const macSees = await mac.read(later, "bob");
    expect({ macSees }).toEqual({ macSees: "running 10 minutes late" });
  });

  it("R5-9. an old computer unlocking with the recovery key of a start over loses its old keys for good if its one write fails: the joined version was already saved over its own", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    // The network drops while `failWrite` is set: a write of Alice's fails as fetch does.
    let failWrite = false;
    const honest = server.apiFor.bind(server);
    server.apiFor = (userId: string) => {
      const api = honest(userId);
      return new Proxy(api, {
        get: (target, name: keyof DMKeysApi) => (name === "putKeyBackup" && userId === "alice"
          ? (...args: Parameters<DMKeysApi["putKeyBackup"]>) => {
            if (!failWrite) return target.putKeyBackup(...args);
            failWrite = false;
            return Promise.reject(new TypeError("Failed to fetch"));
          }
          : target[name]),
      });
    };
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const bobPc = new Computer(server, "Bob's PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await bobPc.signIn("bob");
    await bobPc.account.setUp(generateRecoveryKey());
    const fromBefore = await mac.send(DM, "bob", "the flat's wifi password is hunter2");
    await server.settle();

    // The Mac is lost. Away from home with no recovery key, Alice starts over on a new PC.
    const pc = new Computer(server, "New PC");
    await pc.signIn("alice");
    const fresh = generateRecoveryKey();
    await pc.account.startOver(fresh, server.approve("alice"));
    await server.settle();
    // Back home, the laptop signs in again: it kept its keys, and reads what the account wrote before.
    await laptop.signIn("alice");
    expect(await laptop.read(fromBefore, "bob")).toBe("the flat's wifi password is hunter2");
    // Alice enters the new recovery key there, as its alert asks, and the Wi-Fi drops for a moment.
    failWrite = true;
    const unlock = await laptop.account.unlock(fresh).then((r) => (r.ok ? "ok" : r.reason), (e: Error) => e.message);
    // The app reconnects (or restarts) and she tries again.
    await laptop.signIn("alice");
    const again = laptop.account.mode === "locked" ? await laptop.account.unlock(fresh).then((r) => (r.ok ? "ok" : r.reason)) : laptop.account.mode;
    await server.settle();
    // Its joining never reached the server: it is locked again, as a new computer is, and the
    // recovery key brings it in (review 6, R6-1c). Its old keys stay all along.
    expect({ unlock, again, laptopReads: await laptop.read(fromBefore, "bob") })
      .toEqual({ unlock: "Failed to fetch", again: "ok", laptopReads: "the flat's wifi password is hunter2" });
  });

  it("R5-10. a computer the thief links from the stolen laptop is announced only in memory: one restart of Alice's app and nothing ever says it joined, and it reads on after the laptop's removal", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Stolen laptop");
    // The thief's own machine, which it names as Alice's is.
    const thief = new Computer(server, "Mac");
    const bobPc = new Computer(server, "Bob's PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await bobPc.signIn("bob");
    await bobPc.account.setUp(generateRecoveryKey());
    await mac.signIn("alice");
    mac.account.dismissJoined();
    // The thief signs in to Flux on its machine (approving the sign-in in the laptop's browser,
    // which is signed in to Athion), and links it from the laptop with the app's own Add a
    // computer, typing both codes: the honest server takes it, as it does any link.
    await thief.signIn("alice");
    await link(thief, laptop);
    await server.settle();
    const whileRunning = mac.account.joined.map((d) => d.name);
    // Alice's Mac restarts (an update, a reboot) before she opens a DM and sees the notice.
    await mac.signIn("alice");
    const afterRestart = mac.account.joined.map((d) => d.name);
    // She learns the laptop was stolen and removes it.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await bobPc.account.acknowledge("alice");
    const secret = await bobPc.send(DM, "alice", "sent after the laptop was removed");
    await thief.signIn("alice");
    const thiefReads = await thief.read(secret, "bob");
    expect({ whileRunning, afterRestart, computers: (await mac.account.devices()).map((d) => d.name), thiefReads })
      .toEqual({ whileRunning: ["Mac"], afterRestart: ["Mac"], computers: ["Mac", "Mac"], thiefReads });
  });
});
