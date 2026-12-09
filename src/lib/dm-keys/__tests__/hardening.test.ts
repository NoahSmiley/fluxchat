// The DM keys after the security review (docs/E2EE.md, "Trusting a version"): what the review's
// own proofs (review-poc.test.ts) don't already pin down.
import { describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ApiError } from "@/lib/api/base.js";
import { loadAccount, saveAccount } from "../local.js";
import { AFTER_REPLACED, ApprovalNeeded, CantPutBack, COPIED, NotSealed, RemovalLost, SendHeld, ServerBehind, setUpMark, type DMKeysApi } from "../account.js";
import { decrypt, deriveDMKey, encrypt, encryptV2, messageHeader, newMessageId } from "@/lib/crypto.js";
import {
  aad, exportPair, fromBase64, generateDeviceKey, generateEcdhPair, generateSigningKey, importAesKey, importPrivate, importPublic, keyId,
  parseWireKey, randomBytes, seal, sign, toBase64, toBase64Url, toWireKey, utf8,
} from "../primitives.js";
import { MAX_SHARE_LEN } from "../shares.js";
import { openBackupKey } from "../vault-key.js";
import { newVaultKey } from "@/lib/password/vault.js";
import {
  deviceStatement, newStoredKey, openRing, sealForDevice, sealRing, type Ring, type RingDevice, type StoredKey,
} from "../ring.js";

/** The id of a key as the server hands it out. */
const keyId_ = (wire: string) => keyId(parseWireKey(wire)!);
import { signVersion, verifyVersion, writeFields } from "../versions.js";
import { App06, Computer, joinWithBackupKey, rewrite } from "./computers.js";
import { ordinaryWrite } from "./hostile.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

// Reading one account's record can be held after the read, so something can happen in between.
const { gate } = vi.hoisted(() => ({ gate: { wait: Promise.resolve(), userId: "" } as { wait: Promise<void>; userId: string } }));
vi.mock("../local.js", async (original) => {
  const real = await original<typeof import("../local.js")>();
  return {
    ...real,
    loadAccount: async (...args: Parameters<typeof real.loadAccount>) => {
      const record = await real.loadAccount(...args);
      if (args[1] === gate.userId) await gate.wait;
      return record;
    },
  };
});

function setting() {
  const server = new FakeServer();
  server.dm(DM, "alice", "bob");
  return server;
}

describe("DM keys, hardened", () => {
  it("keeps this computer's device keys where page script can use them but not take them, upgrading older records", async () => {
    const idb = new IDBFactory();
    const fresh = await loadAccount(idb, "alice");
    for (const pair of [fresh.deviceKey, fresh.signingKey]) {
      expect(pair.privateKey).toBeInstanceOf(CryptoKey);
      expect(pair.privateKey.extractable).toBe(false);
      await expect(crypto.subtle.exportKey("jwk", pair.privateKey)).rejects.toThrow();
    }
    // A record from before kept its device key as a JWK and had no signing key.
    const jwk = await exportPair(await generateEcdhPair());
    const { signingKey: _gone, legacyKey: _l, sealedKey: _s, ...older } = fresh;
    await saveAccount(idb, { ...older, userId: "bob", deviceKey: jwk } as unknown as typeof fresh);
    const upgraded = await loadAccount(idb, "bob");
    expect(upgraded.deviceKey.publicKey).toEqual(jwk.publicKey);
    expect(upgraded.deviceKey.privateKey.extractable).toBe(false);
    expect(upgraded.signingKey.privateKey.extractable).toBe(false);
    // Saved that way: the JWK is gone from the record.
    expect(JSON.stringify(await loadAccount(idb, "bob"))).not.toContain(jwk.privateKey.d);
  });

  it("signs every version it writes, as the computer that wrote it", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const [version] = server.user("alice").backups;
    expect(version.writer).toBe(mac.account.local!.deviceId);
    const signingKey = mac.account.ring!.devices.find((d) => d.id === version.writer)!.signingKey!;
    const signed = { ...version, userId: "alice", writer: version.writer! };
    expect(await verifyVersion(signed, version.signature!, signingKey)).toBe(true);
    expect(await verifyVersion({ ...signed, data: version.data.slice(1) }, version.signature!, signingKey)).toBe(false);
  });

  it("after a version it can't trust: stays ready, says so, and writes the account's own over it", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    // Junk from something holding the backup key (a stolen computer): a session alone can't write.
    const latest = server.user("alice").backups[server.user("alice").backups.length - 1];
    const { writeVerifier } = await writeFields(fromBase64(mac.account.local!.backupKey!), null, "alice");
    server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: toBase64(randomBytes(60)), deviceKeys: {}, data: toBase64(randomBytes(100)), writer: null, signature: null,
    }, writeVerifier);
    await server.settle();
    expect(mac.account.mode).toBe("ready");
    expect(mac.account.alert).toBe("untrusted-backup");
    // The newest version is the account's again: the recovery key opens it.
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    expect(newest.version).toBe(latest.version + 2);
    const backupKey = await openBackupKey(newest.sealedKey, recovery, "alice");
    const current = await keyId(parseWireKey(newest.publicKey)!);
    await expect(openRing(newest.data, backupKey, "alice", newest.version, current)).resolves.toMatchObject({ userId: "alice" });
  });

  it("says so when a write of its own finds a version it can't check, as well as writing over it", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    await server.settle();
    // The Mac hears of Carol and writes her down; while that write is on its way, a version it
    // can't check lands first (from something holding the backup key). Its write is refused (409),
    // and the retry writes over that version.
    server.dm("dm-ac", "alice", "carol");
    server.holdWrites("alice");
    const carol = new Computer(server, "Carol's PC");
    await carol.signIn("carol");
    await server.writesWaiting(1);
    const latest = server.user("alice").backups[server.user("alice").backups.length - 1];
    const { writeVerifier } = await writeFields(fromBase64(mac.account.local!.backupKey!), null, "alice");
    server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: toBase64(randomBytes(60)), deviceKeys: {}, data: toBase64(randomBytes(100)), writer: null, signature: null,
    }, writeVerifier);
    server.releaseWrites();
    await server.settle();
    const newest = server.user("alice").backups[server.user("alice").backups.length - 1];
    expect({ alert: mac.account.alert, writer: newest.writer, version: newest.version })
      .toEqual({ alert: "untrusted-backup", writer: mac.account.local!.deviceId, version: latest.version + 2 });
  });

  it("won't write over versions it can't check when some between are gone", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const win = new Computer(server, "Windows");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await win.signIn("alice");
    await win.account.unlock(recovery);
    win.goOffline();
    // While Windows is away, Mac replaces the recovery key (a new backup key, signed by Mac)
    // and nine more versions follow: the server keeps the newest eight.
    await rewrite(mac);
    // Written by something holding the backup key (a session alone can't write).
    const { writeVerifier } = await writeFields(fromBase64(mac.account.local!.backupKey!), null, "alice");
    for (let i = 0; i < 9; i++) {
      const latest = server.user("alice").backups[server.user("alice").backups.length - 1];
      server.inject("alice", {
        publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: latest.deviceKeys, data: toBase64(randomBytes(100)),
        writer: null, signature: null,
      }, writeVerifier);
    }
    const before = server.user("alice").backups.length;
    await win.signIn("alice");
    // It can't tell the newer versions from forgeries: it keeps its keys and writes nothing.
    expect(win.account.mode).toBe("ready");
    expect(win.account.alert).toBe("untrusted-backup");
    expect(server.user("alice").backups.length).toBe(before);
  });

  it("counts a version as written when only the answer was lost", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    const honest = server.apiFor.bind(server);
    let lose = true;
    server.apiFor = (userId: string) => {
      const api = honest(userId);
      return {
        ...api,
        putKeyBackup: async (write, grant) => {
          const answer = await api.putKeyBackup(write, grant);
          if (lose) {
            lose = false;
            throw new TypeError("Failed to fetch");
          }
          return answer;
        },
      };
    };
    await mac.signIn("alice");
    await expect(mac.account.setUp(newVaultKey())).resolves.toBeUndefined();
    expect(server.user("alice").backups.length).toBe(1);
    expect(mac.account.mode).toBe("ready");
  });

  it("reads a contact's keys one by one: a malformed one is skipped, the rest still work", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await pc.signIn("bob");
    const hello = await pc.send(DM, "alice", "hello");
    server.user("bob").history.set(btoa(JSON.stringify({ kty: "EC", crv: "P-256", x: "AAAA", y: "AAAA" })), { firstSeen: "", lastSeen: "9" });
    mac.account.clearCaches();
    expect(await mac.read(hello, "bob")).toBe("hello");
  });

  it("announces a computer that joins on the account's other computers, not on itself", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    const win = new Computer(server, "Windows");
    await win.signIn("alice");
    await win.account.unlock(recovery);
    await server.settle();
    expect({ mac: mac.account.joined.map((d) => d.name), win: win.account.joined.map((d) => d.name) }).toEqual({ mac: ["Windows"], win: [] });
    mac.account.dismissJoined();
    expect(mac.account.joined).toEqual([]);
  });

  it("sets up only with an approval for the key it sets up with", async () => {
    const server = setting();
    server.requireSetupApproval = true;
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await expect(mac.account.setUp(newVaultKey())).rejects.toBeInstanceOf(ApprovalNeeded);
    const keyId = await mac.account.prepareSetup();
    await expect(mac.account.setUp(newVaultKey(), server.approve("alice", { action: "setup", keyId: "k".repeat(43) })))
      .rejects.toBeInstanceOf(ApprovalNeeded);
    await mac.account.setUp(newVaultKey(), server.approve("alice", { action: "setup", keyId }));
    expect(mac.account.mode).toBe("ready");
    expect(await keyId_(server.user("alice").current!)).toBe(keyId);
  });

  it("warns when someone who wasn't set up sets up under a key never seen for them", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    await mac.send(DM, "bob", "hi");
    // Bob sets up keeping the key Alice knew: nothing to say.
    await pc.account.setUp(newVaultKey());
    await server.settle();
    expect(mac.account.notices.size).toBe(0);
    // Carol, not set up, is set up under a key Alice never saw for her.
    server.dm("dm-ac", "alice", "carol");
    const carol = new Computer(server, "Carol's PC");
    await carol.signIn("carol");
    await mac.send("dm-ac", "carol", "hi carol");
    const wire = toWireKey((await newStoredKey()).publicKey);
    server.user("carol").history.set(wire, { firstSeen: "", lastSeen: "" });
    server.user("carol").current = wire;
    server.user("carol").backups.push({
      version: 1, publicKey: wire, sealedKey: "c2VhbGVk", deviceKeys: {}, data: "ZGF0YQ==", createdAt: "", writer: null, signature: null,
    });
    await mac.account.theirKeyChanged("carol");
    expect(mac.account.notices.get("carol")).toMatchObject({ kind: "changed" });
  });

  it("after a restart reads with the keys it has, and fetches them again before sending", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    const hello = await pc.send(DM, "alice", "hello");
    expect(await mac.read(hello, "bob")).toBe("hello");
    // It starts again and can't reach the server (its session was signed out with its removal, say).
    await mac.account.start();
    const fetches = vi.spyOn(mac.api, "getPublicKeys").mockRejectedValue(new ApiError(401, {}));
    expect(await mac.read(hello, "bob")).toBe("hello");
    // Sending fetches Bob's keys again first.
    await expect(mac.send(DM, "bob", "hi")).rejects.toBeInstanceOf(ApiError);
    expect(fetches).toHaveBeenCalledTimes(1);
  });

  it("passes over shares longer than any this app makes, and the longest it makes fits", async () => {
    const keys = Array.from({ length: 256 }, () => toBase64(randomBytes(32)));
    const sealed = await seal(await importAesKey(randomBytes(32)), utf8(JSON.stringify({ keys })), aad("flux-dm-reshare-v1", "dm", "alice", "k"));
    expect(sealed.length).toBeLessThanOrEqual(MAX_SHARE_LEN);
    const server = setting();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    await mac.send(DM, "bob", "hi");
    await server.settle();
    await pc.api.shareKeys(DM, toBase64(randomBytes(MAX_SHARE_LEN)));
    const keyFetches = vi.spyOn(mac.api, "getPublicKeys");
    expect(await mac.account.receiveShares(DM, "bob")).toBe(false);
    expect(keyFetches).not.toHaveBeenCalled();
  });

  it("tries each key share once, in one pass at a time per conversation", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    await mac.send(DM, "bob", "hi");
    await server.settle();
    for (let i = 0; i < 3; i++) await pc.api.shareKeys(DM, toBase64(randomBytes(64)));
    const fetches = vi.spyOn(mac.api, "getKeyShares");
    const keyFetches = vi.spyOn(mac.api, "getPublicKeys");
    // Four dm_key_share events at once: the pass running and one after it.
    await Promise.all([1, 2, 3, 4].map(() => mac.account.receiveShares(DM, "bob")));
    expect(fetches.mock.calls.length).toBeLessThanOrEqual(2);
    // Nothing new since: nothing is tried, nor are Bob's keys fetched again.
    fetches.mockClear();
    keyFetches.mockClear();
    expect(await mac.account.receiveShares(DM, "bob")).toBe(false);
    expect({ shareFetches: fetches.mock.calls.length, keyFetches: keyFetches.mock.calls.length }).toEqual({ shareFetches: 1, keyFetches: 0 });
  });

  it("keeps what it learns about someone while it restarts", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await pc.signIn("bob");
    await server.settle();
    expect(mac.account.ring?.contacts.bob ?? mac.account.local!.contacts.bob).toMatchObject({ setUp: false });
    // The Mac starts again (a new gateway connection). Its record is read, and before the start
    // goes on with it, Bob sets up and the Mac hears so: that he did must survive the restart.
    let release!: () => void;
    gate.wait = new Promise<void>((go) => (release = go));
    gate.userId = "alice";
    const restart = mac.account.start();
    await new Promise((r) => setTimeout(r, 50));
    await pc.account.setUp(newVaultKey());
    // (Not settle(): the Mac's own backup event waits behind the held start.)
    await new Promise((r) => setTimeout(r, 200));
    release();
    gate.wait = Promise.resolve();
    await restart;
    // Right after the restart, before anything reads the record again.
    const kept = () => ({ ...mac.account.local!.ring?.contacts, ...mac.account.local!.contacts }.bob);
    expect(kept()).toMatchObject({ setUp: true });
    await server.settle();
    expect(kept()).toMatchObject({ setUp: true });
  });

  it("refuses a public key that isn't a point on P-256, as the server does", async () => {
    const server = setting();
    const bad = btoa(JSON.stringify({ kty: "EC", crv: "P-256", x: "A".repeat(43), y: "A".repeat(43) }));
    await expect(server.apiFor("bob").setPublicKey(bad)).rejects.toBeInstanceOf(ApiError);
    expect(server.user("bob").history.size).toBe(0);
  });

  it("waits for the person here when another of their computers accepted someone's new key", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();
    // While the Mac is asleep, Bob starts over and Alice accepts his new key on her laptop.
    mac.goOffline();
    pc.clearData();
    await pc.signIn("bob");
    await pc.account.startOver(server.approve("bob"));
    await server.settle();
    expect(await laptop.account.acknowledge("bob")).toBe(true);
    await server.settle();
    // The Mac takes the laptop's version, but not that acceptance: it says Bob's key changed, and
    // sends nothing to him until Alice accepts it there too.
    await mac.signIn("alice");
    expect(mac.account.notices.get("bob")).toMatchObject({ kind: "changed", contact: { publicKey: server.user("bob").current } });
    await expect(mac.send(DM, "bob", "to the new key?")).rejects.toBeInstanceOf(SendHeld);
    expect(await mac.account.acknowledge("bob")).toBe(true);
    const sent = await mac.send(DM, "bob", "accepted here too");
    expect(await pc.read(sent, "alice")).toBe("accepted here too");
  });

  it("sends a set-up person v2, which names its sender, keys and id, and a 0.6 app v1", async () => {
    const server = setting();
    server.dm("dm-ac", "alice", "carol");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    const carol = new App06(server, new IDBFactory(), "carol");
    await carol.start();
    const toBob = await mac.send(DM, "bob", "to Bob");
    expect(messageHeader(toBob.ciphertext)).toEqual({
      id: toBob.id, from: await keyId_(server.user("alice").current!), to: await keyId_(server.user("bob").current!), setUp: true,
    });
    expect(await pc.read(toBob, "alice")).toBe("to Bob");
    expect(await laptop.read(toBob, "bob")).toBe("to Bob");
    const fromBob = await pc.send(DM, "alice", "from Bob");
    expect(await mac.read(fromBob, "bob")).toBe("from Bob");
    // Carol's 0.6 app reads v1 only: the text, after the set-up mark (invisible characters).
    const toCarol = await mac.send("dm-ac", "carol", "to Carol");
    expect(messageHeader(toCarol.ciphertext)).toBeNull();
    expect(await carol.read(toCarol, "alice")).toBe(`${await setUpMark("alice")}to Carol`);
    // Delivered under another id it is a copy; said to be from Bob, it doesn't open.
    expect(await pc.read({ ...toBob, id: "m-elsewhere" }, "alice")).toBe(COPIED);
    expect(await pc.read({ ...toBob, senderId: "bob" }, "alice")).toMatch(/^\[encrypted message/);
  });

  it("doesn't show a message sealed with a key of hers dated after a removal replaced it, on any computer that saw the removal; earlier ones still read", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const win = new Computer(server, "Windows");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [win, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    const before = await pc.send(DM, "alice", "before the removal");
    await server.settle();
    // What a removed laptop keeps: the account key of the time.
    const ring = laptop.account.ring!;
    let old: StoredKey | undefined;
    for (const k of ring.keys) if ((await keyId(k.publicKey)) === ring.current) old = k;
    if (!old) throw new Error("the laptop holds the account key");
    await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    // A message to the old key, dated after the removal: made with the laptop's copy of it.
    const bob = server.user("bob").current!;
    const pair = await deriveDMKey(await importPrivate(old.privateKey), await importPublic(parseWireKey(bob)!), DM);
    const id = newMessageId();
    const forged = server.sendDm("bob", DM, await encryptV2("from the laptop, as Bob", pair, { dmChannelId: DM, senderId: "bob" },
      { id, from: await keyId_(bob), to: ring.current, setUp: true }), 1, false, id);
    // The Mac, which removed it, and Windows, which saw the removal, don't show it; both read Bob's
    // earlier message as before.
    for (const c of [mac, win]) {
      expect(await c.read(forged, "bob")).toBe(AFTER_REPLACED);
      expect(await c.read(before, "bob")).toBe("before the removal");
    }
  });

  it("goes on past a server gone back: Alice sends with her newer key and offers to put it back, Bob seals to the key he accepted, not the older one named again", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await mac.send(DM, "bob", "hi");
    await pc.send(DM, "alice", "hi back");
    await server.settle();
    const alice = server.user("alice");
    const snapshot = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };
    const laptopId = laptop.account.local!.deviceId;
    await mac.account.removeDevice(laptopId, server.approve("alice"));
    await server.settle();
    expect(await pc.account.acknowledge("alice")).toBe(true);
    const newKey = mac.account.ring!.current;
    // The server's database goes back to before the removal.
    Object.assign(alice, snapshot);
    alice.removedDevices.clear();
    await mac.signIn("alice");
    await pc.signIn("bob");
    expect(mac.account.alert).toBe("server-behind");
    await expect(rewrite(mac)).rejects.toBeInstanceOf(ServerBehind);
    // Bob isn't asked to take Alice's older key back, and seals to the one he accepted.
    const toAlice = await pc.send(DM, "alice", "to your new key");
    expect(pc.account.notices.has("alice")).toBe(false);
    expect(messageHeader(toAlice.ciphertext)?.to).toBe(newKey);
    expect(await mac.read(toAlice, "bob")).toBe("to your new key");
    // Re-sharing to Bob isn't refused either, as sending isn't (it was, as out of date).
    await expect(mac.account.reshare(DM, "bob")).resolves.toBeTypeOf("number");
    // Putting the Mac's version back removes the laptop again; then Alice writes as before.
    expect(await mac.account.restoreChange()).toEqual({ action: "remove", deviceId: laptopId, keyId: newKey });
    await mac.account.restoreServer(server.approve("alice"));
    await server.settle();
    expect({ alert: mac.account.alert, current: await keyId_(alice.current!) }).toEqual({ alert: null, current: newKey });
    await expect(rewrite(mac)).resolves.toBe(true);
  });

  it("never offers Bob a key of Alice's his computer saw her move on from, though he never accepted it: a server gone back to it changes nothing (review 9)", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await mac.send(DM, "bob", "hi");
    await pc.send(DM, "alice", "hi back");
    await server.settle();
    const alice = server.user("alice");
    // Alice's key changes (a rotation): Bob is shown it, and doesn't take it yet.
    await mac.account.prepareKeyChange();
    await mac.account.rotateKey(server.approve("alice"));
    await server.settle();
    const shown = mac.account.ring!.current;
    expect(pc.account.notices.get("alice")?.contact.keyId).toBe(shown);
    const snapshot = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };
    // It changes again before he does (she removes a computer, say); he accepts the newest.
    await mac.account.prepareKeyChange();
    await mac.account.rotateKey(server.approve("alice"));
    await server.settle();
    const newest = mac.account.ring!.current;
    expect(pc.account.notices.get("alice")?.contact.keyId).toBe(newest);
    expect(await pc.account.acknowledge("alice", newest)).toBe(true);
    // The server goes back to the key he was shown: not offered, and he seals to the one he took.
    Object.assign(alice, snapshot);
    await pc.signIn("bob");
    expect(await keyId_(alice.current!)).toBe(shown);
    expect(pc.account.notices.has("alice")).toBe(false);
    const sent = await pc.send(DM, "alice", "to your newest key");
    expect(messageHeader(sent.ciphertext)?.to).toBe(newest);
    expect(await mac.read(sent, "bob")).toBe("to your newest key");
  });

  it("takes a removal only from an approved key change: a member's ordinary write that lists a computer as removed changes nothing, on a walk or a first look", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const laptop = new Computer(server, "Stolen laptop");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [pc, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await mac.signIn("alice");
    const pcId = pc.account.local!.deviceId;
    const ring = laptop.account.ring!;
    expect(await ordinaryWrite(laptop, { ...ring, devices: ring.devices.filter((d) => d.id !== pcId), removedDevices: [pcId] })).toBe(true);
    // A walk (the Mac, online, hears of the version): it keeps the PC, takes no removal, and says
    // the backup was tampered with.
    expect({ alert: mac.account.alert, removed: mac.account.local!.removedDevices ?? [], pc: mac.account.ring!.devices.some((d) => d.id === pcId) })
      .toEqual({ alert: "tampered", removed: [], pc: true });
    // A first look at that version (a new computer, by the recovery key): the same.
    const fresh = new Computer(server, "New computer");
    await fresh.signIn("alice");
    expect(await fresh.account.unlock(recovery)).toEqual({ ok: true });
    expect({ removed: fresh.account.local!.removedDevices ?? [], pc: fresh.account.ring!.devices.some((d) => d.id === pcId) }).toEqual({ removed: [], pc: true });
    // Removing the laptop, with its approval, is the removal: the PC stays in and keeps reading.
    const laptopId = laptop.account.local!.deviceId;
    await mac.account.removeDevice(laptopId, server.approve("alice"));
    await server.settle();
    await pc.signIn("alice");
    expect({ pc: pc.account.mode, removed: pc.account.local!.removedDevices }).toEqual({ pc: "ready", removed: [laptopId] });
  });

  /**
   * A PC off its own line: it writes once more and sleeps, the Mac removes the laptop (a new vault
   * key), and the server goes back to before the PC's write; the Mac puts its version back, under a
   * lower number than the PC's. `ownLine` is the server as it was before it went back, the PC's
   * own line (its write, then the removal).
   */
  async function pcOffItsLine() {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const laptop = new Computer(server, "Laptop");
    const bobPc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [pc, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await bobPc.signIn("bob");
    await bobPc.account.setUp(newVaultKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();
    const alice = server.user("alice");
    const copy = () => ({
      backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers),
      removedDevices: new Set(alice.removedDevices),
    });
    const snapshot = copy();
    // The PC writes once more (it meets Carol), then sleeps; the Mac removes the laptop.
    server.dm("dm-a-carol", "alice", "carol");
    await new Computer(server, "Carol's PC").signIn("carol");
    await pc.account.safetyCodeFor("carol");
    await server.settle();
    pc.goOffline();
    await mac.account.prepareKeyChange();
    const newRecovery = mac.account.preparedVaultKey!;
    await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    const ownLine = copy();
    // The server goes back; the Mac puts its version back (under a lower number than the PC's).
    Object.assign(alice, snapshot);
    alice.removedDevices.clear();
    await mac.signIn("alice");
    await mac.account.restoreServer(server.approve("alice"));
    await server.settle();
    await pc.signIn("alice");
    return { server, mac, pc, alice, newRecovery, ownLine };
  }

  it("doesn't take a server whose copy names a key it never held for one gone back: it sends nothing, writes nothing and offers its recovery key, not Put mine back", async () => {
    const { server, mac, pc, alice, newRecovery } = await pcOffItsLine();
    expect({ alert: pc.account.alert, offer: await pc.account.restoreChange() }).toEqual({ alert: "untrusted-backup", offer: null });
    await expect(pc.send(DM, "bob", "from the PC")).rejects.toThrow(/newer encryption key/);
    await expect(rewrite(pc)).rejects.toThrow(/can't check/);
    await expect(pc.account.restoreServer(server.approve("alice"))).rejects.toBeInstanceOf(CantPutBack);
    // Its recovery key (the removal's) brings it in, by a rotation: off its own line, the PC can't
    // tell that key from one the account moved on from on a line the server hides from it, so it
    // seals nothing with it (the vault key the server hands it may be a retired one).
    expect(await pc.account.unlock(newRecovery)).toEqual({ ok: false, reason: "stale" });
    await pc.account.prepareKeyChange();
    const next = pc.account.preparedVaultKey!;
    // The Mac writes meanwhile (it meets Dave), and its write goes in first: the PC's is refused
    // (409), and it tries again from the Mac's with the same approval (the server takes an
    // approval only with the write it approves).
    server.holdWrites("alice");
    server.dm("dm-a-dave", "alice", "dave");
    await new Computer(server, "Dave's PC").signIn("dave");
    const macWrites = mac.account.safetyCodeFor("dave");
    await server.writesWaiting(1);
    const conflicts = server.conflicts;
    const rejoined = pc.account.rejoin(newRecovery, server.approve("alice"));
    await server.writesWaiting(2);
    server.releaseWrites();
    await macWrites;
    // Still off its own line on the retry: it joined by the rotation, sealed with the new vault key.
    expect(await rejoined).toBe(next);
    await server.settle();
    expect(server.conflicts).toBeGreaterThan(conflicts);
    expect(pc.account.ring!.current).toBe(mac.account.ring!.current);
    expect(mac.account.ring!.current).toBe(await keyId_(alice.current!));
    const latest = alice.backups[alice.backups.length - 1];
    const opens = (vault: string) => openBackupKey(latest.sealedKey, vault, "alice").then(() => true, () => false);
    expect(await opens(newRecovery)).toBe(false);
    expect(await opens(next)).toBe(true);
  });

  it("a rejoin whose retry finds the latest back on its own line joins without the rotation, and hands no vault key to put in the vault", async () => {
    const { server, pc, alice, newRecovery, ownLine } = await pcOffItsLine();
    expect(await pc.account.unlock(newRecovery)).toEqual({ ok: false, reason: "stale" });
    await pc.account.prepareKeyChange();
    const next = pc.account.preparedVaultKey!;
    // The rotation's write is refused (409): meanwhile the server came back to the PC's own line (its
    // version, then the Mac's removal), which the retry finds.
    const ownLatest = ownLine.backups[ownLine.backups.length - 1].version;
    const put = pc.api.putKeyBackup;
    let refused = 0;
    pc.api.putKeyBackup = async (write, grant) => {
      if (refused++ === 0) {
        Object.assign(alice, {
          ...ownLine, backups: [...ownLine.backups], history: new Map(ownLine.history), verifiers: new Map(ownLine.verifiers),
          removedDevices: new Set(ownLine.removedDevices),
        });
        throw new ApiError(409, { error: "The key backup changed meanwhile", version: ownLatest });
      }
      return put(write, grant);
    };
    // Nothing sealed with the new vault key: rejoin answers null, so the app leaves the vault as it is.
    expect(await pc.account.rejoin(newRecovery, server.approve("alice"))).toBeNull();
    await server.settle();
    expect(refused).toBeGreaterThan(0);
    // It joined as unlock does: the removal's key, which the vault's key still opens.
    expect(alice.current).toBe(ownLine.current);
    expect(pc.account.ring!.current).toBe(await keyId_(alice.current!));
    const latest = alice.backups[alice.backups.length - 1];
    const opens = (vault: string) => openBackupKey(latest.sealedKey, vault, "alice").then(() => true, () => false);
    expect(await opens(newRecovery)).toBe(true);
    expect(await opens(next)).toBe(false);
    // Its write followed its own line's latest (the removal).
    expect(latest.writer).toBe(pc.account.local!.deviceId);
    expect(latest.version).toBe(ownLatest + 1);
    // So a new computer still joins with the vault's key.
    const fresh = new Computer(server, "New PC");
    await fresh.signIn("alice");
    expect(await fresh.account.unlock(newRecovery)).toEqual({ ok: true });
  });

  it("shows a contact's v1 message sealed to a replaced key only while they aren't set up: not one from a set-up contact, nor one from the account itself", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();
    const ring = laptop.account.ring!;
    let old = ring.keys[0];
    for (const k of ring.keys) if ((await keyId(k.publicKey)) === ring.current) old = k;
    await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    // With the old key, and a server that stores what it likes: v1 messages as Bob's and as Alice's.
    const pair = await deriveDMKey(await importPrivate(old.privateKey), await importPublic(parseWireKey(server.user("bob").current!)!), DM);
    const asBob = server.sendDm("bob", DM, await encrypt("it's Bob, v1", pair));
    const asAlice = server.sendDm("alice", DM, await encrypt("it's Alice, v1", pair));
    expect({ asBob: await mac.read(asBob, "bob"), asAlice: await mac.read(asAlice, "bob") }).toEqual({ asBob: AFTER_REPLACED, asAlice: AFTER_REPLACED });
  });

  it("keeps what it announced until the person dismisses it, and after a removal names the computers that joined while the removed one was in", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Stolen laptop");
    const thief = new Computer(server, "Thief's machine");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await mac.signIn("alice");
    mac.account.dismissJoined();
    await thief.signIn("alice");
    await joinWithBackupKey(thief, laptop);
    await server.settle();
    // A restart keeps the notice, until the person dismisses it.
    await mac.signIn("alice");
    expect(mac.account.joined.map((d) => d.name)).toEqual(["Thief's machine"]);
    mac.account.dismissJoined();
    await mac.signIn("alice");
    expect(mac.account.joined).toEqual([]);
    // Removing the laptop names the computer that joined while it was in, across a restart too.
    await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    await mac.signIn("alice");
    expect(mac.account.joinedWhile).toEqual({ removed: "Stolen laptop", devices: [expect.objectContaining({ name: "Thief's machine" })] });
    mac.account.dismissJoinedWhile();
    await mac.signIn("alice");
    expect(mac.account.joinedWhile).toBeNull();
  });

  it("pins, when a message says its sender set up, the key it was sealed with: not a key the server swapped in meanwhile, which waits for the person", async () => {
    const server = setting();
    let swapped: string | null = null;
    const honest = server.apiFor.bind(server);
    // To Alice only, once it chooses: Bob isn't set up, and his key is the server's.
    server.apiFor = (userId: string) => {
      const api = honest(userId);
      return new Proxy(api, {
        get: (target, name: keyof DMKeysApi) => (name === "getPublicKeys" && userId === "alice"
          ? async (id: string) => {
            const real = await target.getPublicKeys(id);
            return id === "bob" && swapped ? { current: swapped, setUp: false, keys: [{ publicKey: swapped }, ...real.keys] } : real;
          }
          : target[name]),
      });
    };
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await pc.signIn("bob");
    expect(await mac.read(await pc.send(DM, "alice", "hi"), "bob")).toBe("hi");
    const bobKey = await keyId_(server.user("bob").current!);
    await pc.account.setUp(newVaultKey());
    swapped = toWireKey((await newStoredKey()).publicKey);
    await mac.account.theirKeyChanged("bob");
    // Bob's message says he set up, sealed with his own key: that one is pinned, and the server's waits.
    expect(await mac.read(await pc.send(DM, "alice", "I set up"), "bob")).toBe("I set up");
    expect(mac.account.local!.contacts.bob ?? mac.account.ring!.contacts.bob).toMatchObject({ keyId: bobKey, setUp: true });
    expect(mac.account.notices.get("bob")?.kind).toBe("changed");
    await expect(mac.send(DM, "bob", "the door code")).rejects.toBeInstanceOf(SendHeld);
  });

  it("puts back, with a start-over approval, a start over that a restore lost: the server named the key started over from, which this computer saw replaced", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const bob = new Computer(server, "Bob");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await bob.signIn("bob");
    await bob.account.setUp(newVaultKey());
    await mac.send(DM, "bob", "hi");
    const alice = server.user("alice");
    const before = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };
    const sessions = server.saveSessions();
    // The Mac is lost with its recovery key; Alice starts over on a new PC.
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    await pc.account.startOver(server.approve("alice"));
    const started = pc.account.ring!.current;
    // The server's database goes back to before that; Alice signs in again.
    Object.assign(alice, { ...before, backups: [...before.backups], history: new Map(before.history), verifiers: new Map(before.verifiers) });
    server.restoreSessions(sessions);
    await pc.signIn("alice");
    expect(pc.account.alert).toBe("server-behind");
    await expect(pc.send(DM, "bob", "lost?")).rejects.toBeInstanceOf(NotSealed);
    // Put mine back, as the alert offers: a start-over approval, for the key it started over to.
    const change = await pc.account.restoreChange();
    expect(change).toEqual({ action: "start-over", keyId: started });
    await pc.account.restoreServer(server.approve("alice", change!));
    await server.settle();
    expect({ alert: pc.account.alert, current: await keyId_(alice.current!) }).toEqual({ alert: null, current: started });
    await bob.account.theirKeyChanged("alice");
    await bob.account.acknowledge("alice");
    expect(await bob.read(await pc.send(DM, "bob", "back"), "alice")).toBe("back");
  });

  it("keeps, when a computer joins, the keys of theirs it read and sent with before: it takes the account's key for them and still reads its own earlier message", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const bobLaptop = new Computer(server, "Bob's laptop");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    // Bob's PC meets Alice under her first key, then sleeps through her key change.
    expect(await mac.read(await pc.send(DM, "alice", "hi"), "bob")).toBe("hi");
    const met = await keyId_(server.user("alice").current!);
    pc.goOffline();
    await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    // Bob's laptop, before his account sets up, meets her new key and writes to her.
    await bobLaptop.signIn("bob");
    const early = await bobLaptop.send(DM, "alice", "from the laptop, early");
    expect(await bobLaptop.read(early, "alice")).toBe("from the laptop, early");
    // Bob's PC sets his account up, with Alice's key as it met her.
    const bobRecovery = newVaultKey();
    await pc.account.setUp(bobRecovery);
    await server.settle();
    // The laptop joins: it takes the account's entry for Alice, and its own message still reads.
    await bobLaptop.signIn("bob");
    expect(await bobLaptop.account.unlock(bobRecovery)).toEqual({ ok: true });
    expect((bobLaptop.account.local!.contacts.alice ?? bobLaptop.account.ring!.contacts.alice).keyId).toBe(met);
    expect(await bobLaptop.read(early, "alice")).toBe("from the laptop, early");
  });

  it("accepts the key whose code the person compared when no change waits: after a server that swapped a key in at first sight is honest again, the codes matching moves Alice to Bob's own", async () => {
    const server = setting();
    let swapped: string | null = null;
    const honest = server.apiFor.bind(server);
    // To Alice only, while it chooses: Bob set up, under the server's key.
    server.apiFor = (userId: string) => {
      const api = honest(userId);
      return new Proxy(api, {
        get: (target, name: keyof DMKeysApi) => (name === "getPublicKeys" && userId === "alice"
          ? async (id: string) => {
            const real = await target.getPublicKeys(id);
            return id === "bob" && swapped ? { current: swapped, setUp: true, keys: [{ publicKey: swapped }, ...real.keys] } : real;
          }
          : target[name]),
      });
    };
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    const bobKey = await keyId_(server.user("bob").current!);
    // Alice first sees Bob through the lie: his key is taken on trust (todo.md).
    swapped = toWireKey((await newStoredKey()).publicKey);
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const fooled = await mac.send(DM, "bob", "first");
    expect(messageHeader(fooled.ciphertext)?.to).toBe(await keyId_(swapped));
    // The server is honest again. Bob's own key looks like an older one of his here, so no change
    // waits, and Alice goes on sealing to the server's.
    swapped = null;
    await mac.account.theirKeyChanged("bob");
    expect(mac.account.notices.has("bob")).toBe(false);
    expect(await pc.read(await mac.send(DM, "bob", "still not to you"), "alice")).not.toBe("still not to you");
    // The code she reads to Bob is for his own key, and it matches his: saying so accepts it.
    const shown = await mac.account.safetyCodeFor("bob");
    expect(shown?.keyId).toBe(bobKey);
    expect(await mac.account.acknowledge("bob", bobKey, true)).toBe(true);
    expect(mac.account.local!.contacts.bob ?? mac.account.ring!.contacts.bob).toMatchObject({ keyId: bobKey, verified: true });
    expect(await pc.read(await mac.send(DM, "bob", "now to you"), "alice")).toBe("now to you");
    // Without having compared that code, nothing changes.
    expect(await mac.account.acknowledge("bob", await keyId_(toWireKey((await newStoredKey()).publicKey)), true)).toBe(false);
  });

  it("says it set up inside a v1 message to someone the server says isn't, and a 0.6 app reads the text as written", async () => {
    const server = setting();
    // To Bob, Alice never set up.
    const honest = server.apiFor.bind(server);
    server.apiFor = (userId: string) => {
      const api = honest(userId);
      return new Proxy(api, {
        get: (target, name: keyof DMKeysApi) => (name === "getPublicKeys" && userId === "bob"
          ? async (id: string) => ({ ...(await target.getPublicKeys(id)), ...(id === "alice" && { setUp: false }) })
          : target[name]),
      });
    };
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    // Bob, told Alice isn't set up, writes v1; Alice, knowing Bob is, writes v2.
    const fromBob = await pc.send(DM, "alice", "hi");
    expect(messageHeader(fromBob.ciphertext)).toBeNull();
    expect(await mac.read(fromBob, "bob")).toBe("hi");
    // Under the encryption, Bob's text starts with the set-up mark: what a 0.6 app of Alice's would
    // show (invisible characters, then the text), and what Alice's app strips.
    let bobKey = pc.account.ring!.keys[0];
    for (const k of pc.account.ring!.keys) if ((await keyId(k.publicKey)) === pc.account.ring!.current) bobKey = k;
    const pair = await deriveDMKey(await importPrivate(bobKey.privateKey), await importPublic(parseWireKey(server.user("alice").current!)!), DM);
    expect(await decrypt(fromBob.ciphertext, pair)).toBe(`${await setUpMark("bob")}hi`);
    // Bob's computer learns from Alice's (v2) message that she set up; his next one is v2.
    expect(await pc.read(await mac.send(DM, "bob", "hello"), "alice")).toBe("hello");
    expect(pc.account.local!.contacts.alice ?? pc.account.ring!.contacts.alice).toMatchObject({ setUp: true });
    expect(messageHeader((await pc.send(DM, "alice", "v2 now")).ciphertext)?.setUp).toBe(true);
  });

  it("never sends with nor puts back an account key a computer it removed holds: removing it again, on a server gone back, writes its version back under new keys", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const bob = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await bob.signIn("bob");
    await server.settle();
    const alice = server.user("alice");
    const before = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };
    // The server's database goes back to `before`.
    const restore = () => {
      Object.assign(alice, { ...before, backups: [...before.backups], history: new Map(before.history), verifiers: new Map(before.verifiers) });
      alice.removedDevices.clear();
    };
    const laptopId = laptop.account.local!.deviceId;
    await mac.account.removeDevice(laptopId, server.approve("alice"));
    await server.settle();
    // A restore loses the removal; a new PC joins that copy and removes the Mac: the PC's new key
    // is sealed for the laptop too, as the copy has it.
    restore();
    await mac.signIn("alice");
    const pc = new Computer(server, "PC");
    await pc.signIn("alice");
    expect(await pc.account.unlock(recovery)).toEqual({ ok: true });
    await pc.account.prepareKeyChange();
    const latest = pc.account.preparedVaultKey!;
    await pc.account.removeDevice(mac.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    const exposed = await keyId_(alice.current!);
    expect(alice.backups[alice.backups.length - 1].deviceKeys[laptopId]).toBeDefined();
    // Back with the newest recovery key, the Mac finds the laptop sealed again: it says so, and
    // sends nothing with that key, even once it takes it as its own.
    await mac.signIn("alice");
    await expect(mac.account.unlock(latest)).rejects.toBeInstanceOf(RemovalLost);
    await mac.signIn("alice");
    expect({ alert: mac.account.alert, lost: mac.account.lostRemoval?.id, current: mac.account.ring!.current }).toEqual({ alert: "removal-lost", lost: laptopId, current: exposed });
    await expect(mac.send(DM, "bob", "the laptop would read this")).rejects.toBeInstanceOf(RemovalLost);
    // The server goes back again: the Mac doesn't offer to put that key back, and won't.
    restore();
    await mac.signIn("alice");
    expect({ alert: mac.account.alert, lost: mac.account.lostRemoval?.id, offer: await mac.account.restoreChange() }).toEqual({ alert: "removal-lost", lost: laptopId, offer: null });
    await expect(mac.account.restoreServer(server.approve("alice"))).rejects.toBeInstanceOf(RemovalLost);
    expect(await keyId_(alice.current!)).not.toBe(exposed);
    // Removing the laptop again puts the Mac's version back without it, under new keys. (No tamper
    // alert: the copy that dropped the laptop's removal seals the laptop again, which only a version
    // from before the removal does: a restore, which removal-lost is about.)
    await mac.account.removeDevice(laptopId, server.approve("alice"));
    await server.settle();
    const now = alice.backups[alice.backups.length - 1];
    expect({ current: await keyId_(alice.current!), alert: mac.account.alert, lost: mac.account.lostRemoval, laptopSealed: !!now.deviceKeys[laptopId], removed: alice.removedDevices.has(laptopId) })
      .toEqual({ current: mac.account.ring!.current, alert: null, lost: null, laptopSealed: false, removed: true });
    expect(mac.account.ring!.current).not.toBe(exposed);
    // Bob takes her new key, as the person there does once they compare codes, and reads her.
    await bob.account.theirKeyChanged("alice");
    expect(await bob.account.acknowledge("alice")).toBe(true);
    const message = await mac.send(DM, "bob", "after the laptop's removal");
    expect(await bob.read(message, "alice")).toBe("after the laptop's removal");
  });

  it("doesn't unlock back to an account key it saw replaced: after a restore from before its removal of the laptop, the older recovery key opens nothing on the Mac", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await server.settle();
    const alice = server.user("alice");
    const snapshot = { backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) };
    await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    const newKey = mac.account.ring!.current;
    Object.assign(alice, snapshot);
    alice.removedDevices.clear();
    await mac.signIn("alice");
    expect(mac.account.alert).toBe("server-behind");
    expect(await mac.account.unlock(recovery)).toMatchObject({ ok: false, reason: "older" });
    expect(mac.account.ring!.current).toBe(newKey);
  });

  it("takes someone as set up once a message of theirs says so, whatever the server says after", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await pc.signIn("bob");
    // Bob hasn't set up: his message says so, and nothing is pinned.
    const before = await pc.send(DM, "alice", "not set up yet");
    expect(messageHeader(before.ciphertext)?.setUp).toBe(false);
    expect(await mac.read(before, "bob")).toBe("not set up yet");
    // Once he has, his message says that, and Alice's Mac keeps it: a server that later says he
    // isn't set up and hands out another key gets a warning, not a silent swap.
    await pc.account.setUp(newVaultKey());
    await server.settle();
    expect(await mac.read(await pc.send(DM, "alice", "set up now"), "bob")).toBe("set up now");
    const honest = server.apiFor.bind(server);
    const swapped = toWireKey((await newStoredKey()).publicKey);
    server.apiFor = (userId: string) => {
      const api = honest(userId);
      return new Proxy(api, {
        get: (target, name: keyof typeof api) => (userId === "alice" && name === "getPublicKeys"
          ? async (id: string) => (id === "bob" ? { current: swapped, setUp: false, keys: [{ publicKey: swapped }] } : target.getPublicKeys(id))
          : target[name]),
      });
    };
    await mac.signIn("alice");
    await expect(mac.send(DM, "bob", "to whom?")).rejects.toBeInstanceOf(SendHeld);
    expect(mac.account.notices.get("bob")?.kind).toBe("changed");
  });

  it("judges each version's writer by the keys it first saw for it, whatever a version before said", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await server.settle();
    mac.goOffline();
    laptop.goOffline();
    // With the laptop's backup key, a first version gives the laptop a signing key of the
    // thief's; a second, signed with it as the laptop, hands every computer a new backup key.
    const backupKey = fromBase64(laptop.account.local!.backupKey!);
    const laptopId = laptop.account.local!.deviceId;
    const base = laptop.account.ring!;
    const thief = await generateSigningKey();
    const swapped: Ring = { ...base, devices: base.devices.map((d) => (d.id === laptopId ? { ...d, signingKey: thief.publicKey } : d)) };
    const write = async (ring: Ring, key: Uint8Array<ArrayBuffer>, signer?: CryptoKey) => {
      const latest = (await laptop.api.getKeyBackup()).backup!;
      const version = latest.version + 1;
      const deviceKeys: Record<string, string> = {};
      for (const d of base.devices) deviceKeys[d.id] = await sealForDevice(key, d, "alice", version);
      const content = { publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, key, version) };
      const signature = signer ? await signVersion({ userId: "alice", version, writer: laptopId, ...content }, signer) : null;
      server.inject("alice", { ...content, writer: signer ? laptopId : null, signature }, (await writeFields(key, null, "alice")).writeVerifier);
      await server.settle();
    };
    await write(swapped, backupKey);
    await write(swapped, randomBytes(32), thief.privateKey);
    // The Mac judges the second by the laptop's signing key as it first saw it: not trusted.
    await mac.signIn("alice");
    expect(mac.account.mode).toBe("ready");
    expect(mac.account.local!.backupKey).toBe(toBase64(backupKey));
    expect(mac.account.alert).toBe("tampered");
  });

  it("counts for someone only keys this computer took for them itself: ones another computer adds open nothing as theirs, and a removal drops them", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();
    // Before it is removed, the laptop keeps two keys of the thief's as Bob's, with the key accepted
    // for him unchanged (so no notice): one among the keys seen for him, one among those that
    // opened his messages.
    const seenKey = await newStoredKey();
    const openedKey = await newStoredKey();
    const seenId = await keyId(seenKey.publicKey);
    const base = laptop.account.ring!;
    const bob = base.contacts.bob;
    const backupKey = fromBase64(laptop.account.local!.backupKey!);
    const latest = (await laptop.api.getKeyBackup()).backup!;
    const version = latest.version + 1;
    const planted: Ring = {
      ...base,
      contacts: {
        ...base.contacts,
        bob: { ...bob, seen: [...(bob.seen ?? []), seenId], opened: [...(bob.opened ?? []), toWireKey(openedKey.publicKey)], seenAt: new Date().toISOString() },
      },
    };
    const deviceKeys: Record<string, string> = {};
    for (const d of base.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
    server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(planted, backupKey, version), writer: null, signature: null,
    }, (await writeFields(backupKey, null, "alice")).writeVerifier);
    await server.settle();
    // A server that lists the first among Bob's keys, and delivers what the thief seals as his.
    server.user("bob").history.set(toWireKey(seenKey.publicKey), { firstSeen: "", lastSeen: "9" });
    const forge = async (key: StoredKey, text: string) => {
      const alice = server.user("alice").current!;
      const pair = await deriveDMKey(await importPrivate(key.privateKey), await importPublic(parseWireKey(alice)!), DM);
      const id = newMessageId();
      const header = { id, from: await keyId(key.publicKey), to: await keyId_(alice), setUp: true };
      return server.sendDm("bob", DM, await encryptV2(text, pair, { dmChannelId: DM, senderId: "bob" }, header), 1, false, id);
    };
    const forged = [await forge(seenKey, "from the thief, as Bob"), await forge(openedKey, "the thief again")];
    mac.account.clearCaches();
    for (const message of forged) expect(await mac.read(message, "bob")).toMatch(/^\[encrypted message/);
    const real = await pc.send(DM, "alice", "the real Bob");
    expect(await mac.read(real, "bob")).toBe("the real Bob");
    // Removing the laptop writes Bob's keys as the Mac counts them: a computer that joins after
    // doesn't take the thief's either.
    await mac.account.prepareKeyChange();
    const fresh = mac.account.preparedVaultKey!;
    await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    const ring = await openRing(newest.data, fromBase64(mac.account.local!.backupKey!), "alice", newest.version, await keyId_(newest.publicKey));
    expect(ring.contacts.bob.seen ?? []).not.toContain(seenId);
    expect(ring.contacts.bob.opened ?? []).not.toContain(toWireKey(openedKey.publicKey));
    const win = new Computer(server, "Windows");
    await win.signIn("alice");
    expect(await win.account.unlock(fresh)).toEqual({ ok: true });
    for (const message of forged) expect(await win.read(message, "bob")).toMatch(/^\[encrypted message/);
    expect(await win.read(real, "bob")).toBe("the real Bob");
  });

  it("keeps a removed computer out for good: a version that lists it again or drops the removal raises the alert, and the next write puts the removal back", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const old = new Computer(server, "Old laptop");
    const laptop = new Computer(server, "Laptop");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [old, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await server.settle();
    const oldEntry = mac.account.ring!.devices.find((d) => d.name === "Old laptop")!;
    await mac.account.removeDevice(oldEntry.id, server.approve("alice"));
    await server.settle();
    mac.account.dismissAlert();
    // A version, with the backup key the laptop holds, lists the old laptop again and no removals.
    await laptop.signIn("alice");
    const backupKey = fromBase64(laptop.account.local!.backupKey!);
    const latest = (await laptop.api.getKeyBackup()).backup!;
    const version = latest.version + 1;
    const ring: Ring = { ...laptop.account.ring!, devices: [...laptop.account.ring!.devices, oldEntry], removedDevices: [] };
    const deviceKeys: Record<string, string> = {};
    for (const d of laptop.account.ring!.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
    server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version), writer: null, signature: null,
    }, (await writeFields(backupKey, null, "alice")).writeVerifier);
    await server.settle();
    expect(mac.account.alert).toBe("tampered");
    expect(mac.account.ring!.removedDevices).toContain(oldEntry.id);
    expect(mac.account.ring!.devices.map((d) => d.id)).not.toContain(oldEntry.id);
    // The Mac's next version carries the removal again, and the old laptop gets nothing.
    await rewrite(mac);
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    const written = await openRing(newest.data, fromBase64(mac.account.local!.backupKey!), "alice", newest.version, await keyId_(newest.publicKey));
    expect(written.removedDevices).toContain(oldEntry.id);
    expect(written.devices.map((d) => d.id)).not.toContain(oldEntry.id);
    expect(Object.keys(newest.deviceKeys)).not.toContain(oldEntry.id);
  });

  it("takes in, when a computer already in the account unlocks again, only computers that wrote themselves in: the one that started over and one that joined it", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await server.settle();
    // The laptop's data is cleared and Alice, without her recovery key, starts over on it; then a
    // new PC joins with the new recovery key. The Mac can't check the start over (a computer it
    // never took in signed it): it keeps its keys and says so.
    laptop.clearData();
    await laptop.signIn("alice");
    await laptop.account.prepareKeyChange();
    const fresh = laptop.account.preparedVaultKey!;
    await laptop.account.startOver(server.approve("alice"));
    const pc = new Computer(server, "New PC");
    await pc.signIn("alice");
    expect(await pc.account.unlock(fresh)).toEqual({ ok: true });
    await server.settle();
    await mac.signIn("alice");
    expect({ mode: mac.account.mode, alert: mac.account.alert }).toEqual({ mode: "ready", alert: "untrusted-backup" });
    // The Mac, which knows the account's computers from before, unlocks with the new key: the
    // newest version it opens is the PC's, but the laptop wrote itself in, in a version the
    // server keeps, so both come in, and the Mac writes itself in for both.
    expect(await mac.account.unlock(fresh)).toEqual({ ok: true });
    await server.settle();
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Laptop", "Mac", "New PC"]);
    const backups = server.user("alice").backups;
    expect(Object.keys(backups[backups.length - 1].deviceKeys).sort())
      .toEqual([laptop.account.local!.deviceId, mac.account.local!.deviceId, pc.account.local!.deviceId].sort());
  });

  it("doesn't write back and forth while two computers keep different keys for someone", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await mac.send(DM, "bob", "hi");
    await server.settle();
    pc.clearData();
    await pc.signIn("bob");
    await pc.account.startOver(server.approve("bob"));
    await server.settle();
    // Alice accepts Bob's new key on her laptop; her Mac still waits for her.
    expect(await laptop.account.acknowledge("bob")).toBe(true);
    await server.settle();
    const written = () => server.user("alice").backups[server.user("alice").backups.length - 1].version;
    const before = written();
    // Each starts again, as on a reconnect: neither writes its own view of Bob over the other's.
    await mac.signIn("alice");
    await server.settle();
    await laptop.signIn("alice");
    await server.settle();
    expect(written() - before).toBeLessThanOrEqual(1);
    // Each still goes by its own: the Mac holds what it sends Bob until Alice accepts there.
    await expect(mac.send(DM, "bob", "still waiting")).rejects.toBeInstanceOf(SendHeld);
    expect(mac.account.notices.get("bob")?.kind).toBe("changed");
    expect(await pc.read(await laptop.send(DM, "bob", "accepted here"), "alice")).toBe("accepted here");
  });

  it("leaves out, on a new computer's first look, a computer the version it opens doesn't seal the backup key for", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await server.settle();
    // A version that lists a computer of someone else's making, signed by itself, which the
    // backup key isn't sealed for (the server seals it only for a computer writing itself in).
    const keys = { id: toBase64Url(randomBytes(12)), publicKey: (await generateDeviceKey()).publicKey, signingKey: (await generateSigningKey()).publicKey };
    const signing = await generateSigningKey();
    const plantedKeys = { ...keys, signingKey: signing.publicKey };
    const planted: RingDevice = {
      ...plantedKeys, name: "Mac", platform: "macOS", fingerprint: null, addedAt: new Date().toISOString(),
      proof: await sign(signing.privateKey, deviceStatement("alice", plantedKeys)),
    };
    const backupKey = fromBase64(laptop.account.local!.backupKey!);
    const latest = (await laptop.api.getKeyBackup()).backup!;
    const ring = { ...laptop.account.ring!, devices: [...laptop.account.ring!.devices, planted] };
    const version = latest.version + 1;
    const deviceKeys: Record<string, string> = {};
    for (const d of laptop.account.ring!.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
    server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version), writer: null, signature: null,
    }, (await writeFields(backupKey, null, "alice")).writeVerifier);
    await server.settle();
    const win = new Computer(server, "Windows");
    await win.signIn("alice");
    expect(await win.account.unlock(recovery)).toEqual({ ok: true });
    await server.settle();
    expect((await win.account.devices()).map((d) => d.name).sort()).toEqual(["Laptop", "Mac", "Windows"]);
    expect(win.account.alert).toBe("tampered");
    expect(win.account.joined).toEqual([]);
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    expect(Object.keys(newest.deviceKeys)).not.toContain(planted.id);
  });
});
