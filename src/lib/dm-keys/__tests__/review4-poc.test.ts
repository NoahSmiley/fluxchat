// Fourth adversarial review of the DM keys (2026-12-07, 1193b5f). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the attack works; the failure message shows what leaked
// or what was lost. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import type { DMMessage } from "@/types/shared.js";
import { deriveDMKey, encryptV2, messageHeader, newMessageId } from "@/lib/crypto.js";
import { ApiError } from "@/lib/api/base.js";
import type { DMKeysApi } from "../account.js";
import { Conversation, type MyKey, type TheirKey } from "../candidates.js";
import {
  fromBase64, generateDeviceKey, generateSigningKey, importPrivate, importPublic, keyId, parseWireKey, randomBytes, sign, toBase64Url,
  toWireKey,
} from "../primitives.js";
import { generateRecoveryKey } from "../recovery-key.js";
import {
  deviceStatement, newStoredKey, openForDevice, openRing, sealForDevice, sealRing, type Ring, type RingDevice, type StoredKey,
} from "../ring.js";
import { signVersion, writeFields } from "../versions.js";
import { Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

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

/**
 * A version a computer of the account (a stolen laptop, before it is removed) writes with the
 * backup key it holds, which a compromised server stores as it is: `ring` in place of the latest
 * version's, with the same account key and sealed key, sealed for every computer the ring lists.
 */
async function writeAsMember(server: FakeServer, laptop: Computer, ring: Ring): Promise<void> {
  const backupKey = fromBase64(laptop.account.local!.backupKey!);
  const latest = (await laptop.api.getKeyBackup()).backup!;
  const version = latest.version + 1;
  const deviceKeys: Record<string, string> = {};
  for (const d of ring.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
  server.inject("alice", {
    publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version), writer: null, signature: null,
  }, (await writeFields(backupKey, null, "alice")).writeVerifier);
  await server.settle();
}

/** A computer only the thief holds the keys of, its entry signed by itself, named like Alice's Mac. */
async function plantedComputer() {
  const deviceKey = await generateDeviceKey();
  const signing = await generateSigningKey();
  const keys = { id: toBase64Url(randomBytes(12)), publicKey: deviceKey.publicKey, signingKey: signing.publicKey };
  const device: RingDevice = {
    ...keys, name: "Mac", platform: "macOS", fingerprint: null, addedAt: new Date().toISOString(),
    proof: await sign(signing.privateKey, deviceStatement("alice", keys)),
  };
  return { device, deviceKey };
}

/** What the planted computer reads of Bob's `message` with the newest version's backup key, if it is sealed for it. */
async function readAsPlanted(server: FakeServer, planted: Awaited<ReturnType<typeof plantedComputer>>, message: DMMessage): Promise<string | null> {
  const backups = server.user("alice").backups;
  const newest = backups[backups.length - 1];
  const sealed = newest.deviceKeys[planted.device.id];
  if (!sealed) return null;
  const backupKey = await openForDevice(sealed, planted.deviceKey.privateKey, "alice", planted.device.id, newest.version);
  const loot = await openRing(newest.data, backupKey, "alice", newest.version, await keyId(parseWireKey(newest.publicKey)!));
  return new Conversation(DM, await myKeys(loot.keys), await theirKeys(server, "bob"))
    .open(message.ciphertext, { messageId: message.id, senderId: message.senderId, me: "alice" });
}

describe("review 4 PoCs", () => {
  it("R4-1. the tamper alert's own 'Enter recovery key' takes in, unannounced, the computer the alert was about; the removal then seals it the new backup key", async () => {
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
    mac.account.dismissJoined();

    // As R3-2a: the laptop, with the server's help, writes a version that adds a computer of the
    // thief's. The Mac refuses it and raises the alert; so far, as designed.
    const planted = await plantedComputer();
    const base = laptop.account.ring!;
    await writeAsMember(server, laptop, { ...base, devices: [...base.devices, planted.device] });
    expect(mac.account.alert).toBe("tampered");
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Mac", "Stolen laptop"]);

    // The alert (DMKeysGate's BackupAlert) offers "Enter recovery key", and Alice does: unlock()
    // on a computer that is already set up walks as a first look and takes in every computer the
    // newest version seals the backup key for. Nothing says a computer was added.
    expect(await mac.account.unlock(recovery)).toEqual({ ok: true });
    await server.settle();
    const afterUnlock = { computers: (await mac.account.devices()).map((d) => d.name).sort(), announced: mac.account.joined.map((d) => d.name) };

    // Then she removes the stolen laptop, with a fresh approval and a new recovery key.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await pc.account.acknowledge("alice");
    const secret = await pc.send(DM, "alice", "sent after the laptop was removed");
    const stolenRead = await readAsPlanted(server, planted, secret);
    expect({ afterUnlock, computersAfterRemoval: (await mac.account.devices()).map((d) => d.name), stolenRead })
      .toEqual({ afterUnlock: { computers: ["Mac", "Stolen laptop"], announced: [] }, computersAfterRemoval: ["Mac"], stolenRead: null });
  });

  it("R4-2. after a removal, the removed laptop's copy of the old account key still makes messages that read as Alice's on Bob's computers (a fresh sign-in is enough), and, with the server, as Bob's on Alice's", async () => {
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
    await pc.send(DM, "alice", "hi back");
    await server.settle();

    // What the thief keeps from the laptop: the account key it had (the ring's current key then).
    const ring = laptop.account.ring!;
    const oldId = ring.current;
    let old: StoredKey | undefined;
    for (const k of ring.keys) if ((await keyId(k.publicKey)) === oldId) old = k;
    if (!old) throw new Error("the laptop holds the account key");
    const bobWire = server.user("bob").current!;
    const bobId = await keyId(parseWireKey(bobWire)!);

    // Alice removes the laptop: a new account key, the laptop signed out. Bob accepts her new key.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    expect(await pc.account.acknowledge("alice")).toBe(true);
    await server.settle();
    expect(mac.account.ring!.current).not.toBe(oldId);

    const pair = await deriveDMKey(await importPrivate(old.privateKey), await importPublic(parseWireKey(bobWire)!), DM);
    // No server help needed for this half: the laptop's browser is still signed in to Athion, so
    // the thief signs in to Flux again with one click (a removal signs out only the sessions the
    // laptop claimed) and sends, as Alice, a v2 message sealed under the old pair. The honest server
    // stores it from Alice, marked as from a sign-in that never said which computer it is (which
    // only changes the placeholder of a message no key opens).
    const asAliceId = newMessageId();
    const asAlice = server.sendDm("alice", DM, await encryptV2("It's Alice: send the code to my new number", pair,
      { dmChannelId: DM, senderId: "alice" }, { id: asAliceId, from: oldId, to: bobId, setUp: true }), 1, true, asAliceId);
    // With the server's help, the other way too: to Alice "from Bob".
    const asBobId = newMessageId();
    const asBob = server.sendDm("bob", DM, await encryptV2("It's Bob: my number changed, text me at +1 555 0100", pair,
      { dmChannelId: DM, senderId: "bob" }, { id: asBobId, from: bobId, to: oldId, setUp: true }), 1, false, asBobId);
    const bobSees = await pc.read(asAlice, "alice");
    const aliceSees = await mac.read(asBob, "bob");
    expect({ bobSees, bobWarned: pc.account.notices.has("alice"), aliceSees })
      .toEqual({ bobSees: expect.stringMatching(/^\[/), bobWarned: expect.anything(), aliceSees: expect.stringMatching(/^\[/) });
  });

  it("R4-3. a server that answers 404 to the backup routes puts a set-up computer back on v1, and then shows Alice's own words to her as Bob's (R3-5 again)", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const honest = server.apiFor.bind(server);
    let pretendOld = false;
    const gone = async () => {
      throw new ApiError(404, {});
    };
    server.apiFor = (userId: string) => {
      const api = honest(userId);
      return new Proxy(api, {
        get: (target, name: keyof DMKeysApi) =>
          pretendOld && userId === "alice" && ["getKeyBackup", "listKeyBackups", "getPublicKeys", "touchDevice"].includes(name) ? gone : target[name],
      });
    };
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await server.settle();
    expect(messageHeader((await mac.send(DM, "bob", "first")).ciphertext)).not.toBeNull();

    // The server says it has never heard of key backups (as a rollback would), to Alice only.
    pretendOld = true;
    await mac.signIn("alice");
    // Sending v2 (which an old server would mangle) or refusing to send would both be fine.
    const sent = await mac.send(DM, "bob", "I'll lend you the $500, and you pay me back on Friday").catch(() => null);
    const aliceSeesFromBob = sent ? await mac.read(server.sendDm("bob", DM, sent.ciphertext), "bob") : "[nothing sent]";
    expect({ mode: mac.account.mode, sentV1: !!sent && !messageHeader(sent.ciphertext), aliceSeesFromBob })
      .toEqual({ mode: mac.account.mode, sentV1: false, aliceSeesFromBob: expect.stringMatching(/^\[/) });
  });

  it("R4-6. a server that never tells Alice that Bob set up can swap Bob's key whenever it likes: no warning, and her next message is sealed to its key", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const honest = server.apiFor.bind(server);
    let swapped: string | null = null;
    server.apiFor = (userId: string) => {
      const api = honest(userId);
      return new Proxy(api, {
        get: (target, name: keyof DMKeysApi) => {
          if (userId !== "alice" || name !== "getPublicKeys") return target[name];
          // To Alice only: Bob is never set up, and, once it chooses, his key is the server's.
          return async (id: string) => {
            const real = await target.getPublicKeys(id);
            if (id !== "bob") return real;
            return swapped ? { current: swapped, setUp: false, keys: [{ publicKey: swapped }, ...real.keys] } : { ...real, setUp: false };
          };
        },
      });
    };
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    // Alice's app reads Bob's answer as it arrives (src/stores/dm/events.ts receiveDM).
    expect(await mac.read(await pc.send(DM, "alice", "hi back"), "bob")).toBe("hi back");
    await server.settle();

    // Bob is set up and talks to Alice. Weeks later the server hands Alice its own key as Bob's.
    const evil = await newStoredKey();
    swapped = toWireKey(evil.publicKey);
    await mac.account.theirKeyChanged("bob");
    const sent = await mac.send(DM, "bob", "the door code is 4471").catch(() => null);
    const header = sent ? messageHeader(sent.ciphertext) : null;
    const sealedToServer = header?.to === (await keyId(evil.publicKey)) || (!!sent && !header);
    expect({ warned: mac.account.notices.has("bob"), sealedToServer }).toEqual({ warned: true, sealedToServer: false });
  });

  it("R4-7. after the server's database is restored from a backup taken before a removal, Alice's computers can't send or write, nothing offers a way out, and Bob is asked to take the removed laptop's key back", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Lost laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    await pc.send(DM, "alice", "hi back");
    await server.settle();
    // The nightly backup of flux.db is taken here.
    const alice = server.user("alice");
    const snapshot = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };

    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    expect(await pc.account.acknowledge("alice")).toBe(true);
    await server.settle();

    // The disk dies; the owner restores last night's flux.db. Both apps reconnect.
    Object.assign(alice, snapshot);
    alice.removedDevices.clear();
    await mac.signIn("alice");
    await pc.signIn("bob");
    await pc.account.theirKeyChanged("alice");
    const send = await mac.send(DM, "bob", "are you there?").then(() => "sent", (e: Error) => e.message);
    // The Mac says the server has gone back and offers to put its version back; its key differs
    // from the server's, so that takes a fresh approval (it removes the laptop again).
    const alertBefore = mac.account.alert;
    await mac.account.restoreServer(server.approve("alice"));
    await server.settle();
    const write = await mac.account.replaceRecoveryKey(generateRecoveryKey()).then(() => "written", (e: Error) => e.message);
    expect({ send, alertBefore, write, alert: mac.account.alert, mode: mac.account.mode, bobAskedToTakeOldKey: pc.account.notices.get("alice")?.kind === "changed" })
      .toEqual({ send: "sent", alertBefore: "server-behind", write: "written", alert: null, mode: "ready", bobAskedToTakeOldKey: false });
  });

  it("R4-5. one ordinary write that the honest server takes, from a laptop about to be removed, brings back a computer removed earlier: every write of the Mac's is refused after it, its removal of the laptop included", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const old = new Computer(server, "Old laptop");
    const laptop = new Computer(server, "Stolen laptop");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [old, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await server.settle();
    // Months ago Alice removed her old laptop, as designed.
    const oldEntry = mac.account.ring!.devices.find((d) => d.name === "Old laptop")!;
    await mac.account.removeDevice(oldEntry.id, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await laptop.signIn("alice");
    expect(laptop.account.ring!.removedDevices).toEqual([oldEntry.id]);

    // The second laptop is stolen. The thief writes one ordinary version through the laptop's own
    // session, by every rule the server holds it to: the same account key and backup key, sealed
    // for the same computers, signed by the laptop, showing the write key. Its ring lists the old
    // laptop again (not sealed for it: the server would refuse that) and no removals.
    const backupKey = fromBase64(laptop.account.local!.backupKey!);
    const latest = (await laptop.api.getKeyBackup()).backup!;
    const version = latest.version + 1;
    const ring: Ring = { ...laptop.account.ring!, devices: [...laptop.account.ring!.devices, oldEntry], removedDevices: [] };
    const deviceKeys: Record<string, string> = {};
    for (const d of laptop.account.ring!.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
    const content = { publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version) };
    const writer = laptop.account.local!.deviceId;
    await laptop.api.putKeyBackup({
      expectedVersion: latest.version, ...content, pastPublicKeys: [], writer,
      signature: await signVersion({ userId: "alice", version, writer, ...content }, laptop.account.local!.signingKey.privateKey),
      ...(await writeFields(backupKey, backupKey, "alice")),
    });
    await server.settle();

    // Nothing tells Alice (no alert; the old laptop is just listed again). A new recovery key, and
    // then removing the stolen laptop:
    const alert = mac.account.alert;
    const newRecoveryKey = await mac.account.replaceRecoveryKey(generateRecoveryKey()).then(() => "made", (e: Error) => e.message);
    const removal = await mac.account.removeDevice(writer, generateRecoveryKey(), server.approve("alice")).then(() => "removed", (e: Error) => e.message);
    await server.settle();
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    const laptopStillOpens = await openRing(newest.data, fromBase64(laptop.account.local!.backupKey!), "alice", newest.version,
      await keyId(parseWireKey(newest.publicKey)!)).then(() => true, () => false);
    expect({ alert, newRecoveryKey, removal, laptopStillOpens })
      .toEqual({ alert, newRecoveryKey: "made", removal: "removed", laptopStillOpens: false });
  });
});
