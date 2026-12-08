// Third adversarial review of the DM keys (2026-12-07, ae8afdd). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the attack works; the failure message shows what leaked
// or what was lost. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import type { KeyBackup, KeyBackupWrite, PublicKeyHistory } from "@/lib/api/dmKeys.js";
import { decrypt, deriveDMKey } from "@/lib/crypto.js";
import { DMKeyAccount, type DMKeysApi } from "../account.js";
import { Conversation, type MyKey, type TheirKey } from "../candidates.js";
import { LinkRequester, LinkResponder, type LinkMessage } from "../link.js";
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

/** The conversation key the holder of `privateKey` shares with whoever has `wirePublic`. */
async function conversationKey(privateKey: StoredKey, wirePublic: string): Promise<CryptoKey> {
  return deriveDMKey(await importPrivate(privateKey.privateKey), await importPublic(parseWireKey(wirePublic)!), DM);
}

const readOrNull = (ciphertext: string, key: CryptoKey) => decrypt(ciphertext, key).catch(() => null);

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

/**
 * What a computer of the account (here a stolen one, before it is removed) can write with the
 * backup key it holds: `ring` in place of the latest version's, with the same account key and
 * sealed key, sealed for every computer the ring lists. Put on the server directly, as R2-5 does,
 * rather than rebuilt with the laptop's signature and write key (the server takes it from the
 * laptop's own session, which holds both).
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

describe("review 3 PoCs", () => {
  it("R3-1. a new computer takes a backup key from whoever answers its link request first: a server in the middle gives it a ring of its own, with nothing typed anywhere, and reads what it sends", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();

    // Alice's new laptop is signed in, can't open the backup, and asks to be linked. The server
    // relays the request to nobody: it answers it itself, as "another computer of Alice's".
    // To this one session only it serves a backup of its own making: an account key and a backup
    // key only it knows. Everything else (Bob's keys, Alice's computers) is the real server's.
    const backups = server.user("alice").backups;
    const real = backups[backups.length - 1];
    const evil = await newStoredKey();
    const evilBackupKey = randomBytes(32);
    const version = real.version + 1;
    const ring: Ring = {
      v: 1, userId: "alice", current: await keyId(evil.publicKey), keys: [evil], devices: [], removedDevices: [], contacts: {},
      conversationKeys: {},
    };
    const served: KeyBackup[] = [...server.user("alice").backups];
    const honest = server.apiFor("alice");
    let lying = false;
    const api: DMKeysApi = {
      ...honest,
      getKeyBackup: async (v) => {
        if (!lying) return honest.getKeyBackup(v);
        const found = v === undefined ? served[served.length - 1] : served.find((b) => b.version === v);
        return { backup: found ?? null };
      },
      listKeyBackups: async () => ({ versions: [...served].reverse().map(({ version: n, sealedKey, createdAt }) => ({ version: n, sealedKey, createdAt })) }),
      putKeyBackup: async (w: KeyBackupWrite) => {
        if (!lying) return honest.putKeyBackup(w);
        const n = w.expectedVersion + 1;
        served.push({ version: n, publicKey: w.publicKey, sealedKey: w.sealedKey, deviceKeys: w.deviceKeys, data: w.data, createdAt: new Date().toISOString(), writer: w.writer, signature: w.signature });
        return { version: n };
      },
    };
    const laptop = new DMKeyAccount("alice", api, new IDBFactory(), async () => ({ name: "New laptop", platform: "macOS", fingerprint: null }));
    await laptop.start();
    await server.settle();
    expect(laptop.mode).toBe("locked");

    lying = true;
    served.push({
      version, publicKey: toWireKey(evil.publicKey), sealedKey: real.sealedKey, deviceKeys: {}, data: await sealRing(ring, evilBackupKey, version),
      createdAt: new Date().toISOString(), writer: null, signature: null,
    });
    const inbox: { message: LinkMessage }[] = [];
    const requester = new LinkRequester((message) => inbox.push({ message }), "alice");
    await requester.start();
    const request = inbox.shift()!.message as Extract<LinkMessage, { kind: "request" }>;
    // The server, as connection 99, accepts it with a temporary key of its own.
    const server99 = new LinkResponder((message) => inbox.push({ message }), "alice", 1, request);
    await server99.accept();
    const accept = inbox.shift()!.message as Extract<LinkMessage, { kind: "accept" }>;
    const shown = await requester.accepted(99, accept.publicKey);
    await server99.revealed(1, (inbox.shift()!.message as Extract<LinkMessage, { kind: "reveal" }>).publicKey);
    // Nobody typed the code anywhere: the server works it out from the keys it chose.
    await server99.confirm({ backupKey: evilBackupKey, version }, shown!);
    const payload = inbox.shift()!.message as Extract<LinkMessage, { kind: "payload" }>;
    const handed = await requester.received(99, payload.sealed);
    const joined = await laptop.joinWithBackupKey(new Uint8Array(handed.backupKey), handed.version).then(() => "linked", (e: Error) => e.message);

    // The Mac never saw a request; no code was typed on it. Yet the laptop says "This computer is
    // linked" (LinkDialog) and sends from the server's account key, which the server opens.
    const sealed = await laptop.encrypt(DM, "bob", "my new address is 12 Elm St").catch(() => null);
    const serverRead = sealed ? await readOrNull(sealed, await conversationKey(evil, server.user("bob").current!)) : null;
    expect({ joined, mode: laptop.mode, sendKeyIsTheServers: laptop.ring?.current === ring.current, serverRead })
      .toEqual({ joined: expect.anything(), mode: "locked", sendKeyIsTheServers: false, serverRead: null });
  });

  it("R3-2a. a computer about to be removed adds a computer of its own: the removal keeps it and seals it the new backup key", async () => {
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
    // Alice saw her laptop join.
    mac.account.dismissJoined();

    // Before Alice notices, the thief writes one ordinary version from the laptop: the same ring
    // and keys, plus a computer whose keys only the thief holds, named like Alice's own Mac. Its
    // entry is signed by its own signing key, as a real computer's is.
    const plantedKey = await generateDeviceKey();
    const plantedSigning = await generateSigningKey();
    const plantedId = toBase64Url(randomBytes(12));
    const keys = { id: plantedId, publicKey: plantedKey.publicKey, signingKey: plantedSigning.publicKey };
    const planted: RingDevice = {
      ...keys, name: "Mac", platform: "macOS", fingerprint: null, addedAt: new Date().toISOString(),
      proof: await sign(plantedSigning.privateKey, deviceStatement("alice", keys)),
    };
    const base = laptop.account.ring!;
    await writeAsMember(server, laptop, { ...base, devices: [...base.devices, planted] });
    // The planted computer never wrote itself in, so the Mac doesn't take it in (nor announce it as
    // added) and says the backup was tampered with.
    expect(mac.account.joined.map((d) => d.name)).toEqual([]);
    expect(mac.account.alert).toBe("tampered");

    // Alice removes the stolen laptop, with a fresh approval and a new recovery key.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    await pc.account.acknowledge("alice");
    const secret = await pc.send(DM, "alice", "sent after the laptop was removed");
    // A v2 message opens only as the message it is, read by Alice: the same opening reads it with
    // the Mac's own keys, so a null below means the thief's keys don't open it.
    const reading = { messageId: secret.id, senderId: secret.senderId, me: "alice" };
    const ownRead = await new Conversation(DM, await myKeys(mac.account.ring!.keys), await theirKeys(server, "bob")).open(secret.ciphertext, reading);

    // The thief opens the removal's backup key with the planted computer's device key.
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    let stolenRead: string | null = null;
    if (newest.deviceKeys[plantedId]) {
      const stolen = await openForDevice(newest.deviceKeys[plantedId], plantedKey.privateKey, "alice", plantedId, newest.version);
      const loot = await openRing(newest.data, stolen, "alice", newest.version, await keyId(parseWireKey(newest.publicKey)!));
      stolenRead = await new Conversation(DM, await myKeys(loot.keys), await theirKeys(server, "bob")).open(secret.ciphertext, reading);
    }
    expect({ ownRead, computersAfterRemoval: (await mac.account.devices()).map((d) => d.name).sort(), stolenRead })
      .toEqual({ ownRead: "sent after the laptop was removed", computersAfterRemoval: ["Mac"], stolenRead: null });
  });

  it("R3-2b. the same write plants an 'accepted' key for a contact, dated now (R2-5b's fix covers only future dates): after the removal, a server that hands it out reads what is sent, unwarned", async () => {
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
    await new Promise((r) => setTimeout(r, 5));
    const base = laptop.account.ring!;
    await writeAsMember(server, laptop, {
      ...base,
      contacts: {
        ...base.contacts,
        bob: { ...base.contacts.bob, keyId: evilId, publicKey: evilWire, setUp: true, seenAt: new Date().toISOString(), seen: [evilId] },
      },
    });
    // Alice removes the laptop before her Mac looks at Bob's key again.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();

    // From now on the server hands out the planted key as Bob's, to Alice only.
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

  it("R3-5. the server shows Alice's own words to her as Bob's, and replays them later: a message names neither its sender nor its place", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(generateRecoveryKey());
    await pc.signIn("bob");
    await pc.account.setUp(generateRecoveryKey());
    const sent = await mac.send(DM, "bob", "I'll lend you the $500, and you pay me back on Friday");
    await server.settle();

    // The server stores Alice's ciphertext again, as sent by Bob, today; and again as Alice's, a
    // week later. It can't make up text, but it can say who said it and when.
    const asBob = server.sendDm("bob", DM, sent.ciphertext);
    const replayed = server.sendDm("alice", DM, sent.ciphertext);
    const aliceSeesFromBob = await mac.read(asBob, "bob");
    const bobSeesFromHimself = await pc.read(asBob, "alice");
    const aliceSeesAgain = await mac.read(replayed, "bob");
    expect({ aliceSeesFromBob, bobSeesFromHimself, aliceSeesAgain })
      .toEqual({ aliceSeesFromBob: expect.stringMatching(/^\[/), bobSeesFromHimself: expect.stringMatching(/^\[/), aliceSeesAgain: expect.stringMatching(/^\[/) });
  });

  /** Alice's Mac and Windows PC, and her laptop, which is about to be stolen; Bob to write to. */
  async function threeComputers() {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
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
    await mac.send(DM, "bob", "hi");
    await server.settle();
    return { server, mac, win, laptop, recovery };
  }

  /**
   * A version only the laptop can open: a new backup key sealed for the laptop alone, the same
   * account key (so no approval is asked), signed by `signingKey` as the laptop. The server takes
   * it from the laptop's session, which shows the latest version's write key; put there directly.
   */
  async function evict(server: FakeServer, laptop: Computer, signingKey: CryptoKey): Promise<void> {
    const latest = (await laptop.api.getKeyBackup()).backup!;
    const version = latest.version + 1;
    const backupKey = randomBytes(32);
    const ring = laptop.account.ring!;
    const self = ring.devices.find((d) => d.id === laptop.account.local!.deviceId)!;
    const content = {
      publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: { [self.id]: await sealForDevice(backupKey, self, "alice", version) },
      data: await sealRing({ ...ring, devices: [self] }, backupKey, version),
    };
    const signature = await signVersion({ userId: "alice", version, writer: self.id, ...content }, signingKey);
    server.inject("alice", { ...content, writer: self.id, signature }, (await writeFields(backupKey, null, "alice")).writeVerifier);
    await server.settle();
  }

  it("R3-6a. one ordinary write from the laptop (no approval: the account key stays) locks the Mac and the Windows PC, and the recovery key is called 'older': only starting over helps", async () => {
    const { server, mac, win, laptop, recovery } = await threeComputers();
    // The thief runs Flux on the laptop (its session and keys are there; the inspector is one
    // shortcut away in release builds) and signs one version with the laptop's signing key.
    await evict(server, laptop, laptop.account.local!.signingKey.privateKey);
    await mac.signIn("alice");
    await win.signIn("alice");
    const unlock = await mac.account.unlock(recovery);
    const modes = [mac.account.mode, win.account.mode];
    // The thief's version seals the backup key for the laptop alone, and the server drops what a
    // computer its latest version doesn't seal sends: the Mac says so rather than send into nothing.
    const refused = await mac.send(DM, "bob", "still here").then(() => "sent", (e: Error) => e.message);
    // Removing the laptop, as the alert says, needs no write key: its version seals the Mac again.
    await mac.account.removeDevice(laptop.account.local!.deviceId, generateRecoveryKey(), server.approve("alice"));
    await server.settle();
    const sent = await mac.send(DM, "bob", "still here").then(() => "sent", (e: Error) => e.message);
    expect({ modes, unlock, refused: refused !== "sent", sent })
      .toEqual({ modes: ["ready", "ready"], unlock: { ok: true }, refused: true, sent: "sent" });
  });

  it("R3-6b. the same with only the laptop's data at rest (backup key, session): a first version swaps the laptop's signing key, and the next one is judged against that unchecked ring", async () => {
    const { server, mac, win, laptop, recovery } = await threeComputers();
    // Alice's computers are asleep while the thief writes two versions back to back, with what it
    // copied off the laptop's disk (the laptop's own app isn't running).
    mac.goOffline();
    win.goOffline();
    laptop.goOffline();
    const thiefSigning = await generateSigningKey();
    const laptopId = laptop.account.local!.deviceId;
    const base = laptop.account.ring!;
    await writeAsMember(server, laptop, {
      ...base, devices: base.devices.map((d) => (d.id === laptopId ? { ...d, signingKey: thiefSigning.publicKey } : d)),
    });
    await evict(server, laptop, thiefSigning.privateKey);
    await mac.signIn("alice");
    await win.signIn("alice");
    const unlock = await mac.account.unlock(recovery);
    expect({ modes: [mac.account.mode, win.account.mode], unlock, alert: mac.account.alert })
      .toEqual({ modes: ["ready", "ready"], unlock: { ok: true }, alert: "tampered" });
  });
});
