// One account's DM keys on a computer (src/lib/dm-keys/account.ts) against the server's rules.
import { describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ApiError } from "@/lib/api/base.js";
import type { DeviceClaim } from "@/lib/api/dmKeys.js";
import { ApprovalNeeded, DECRYPTION_FAILED } from "../account.js";
import { readLegacyIdentity, saveAccount, loadAccount } from "../local.js";
import { fromBase64, keyId, parseWireKey, toBase64, toWireKey } from "../primitives.js";
import { newVaultKey } from "@/lib/password/vault.js";
import { openRing } from "../ring.js";
import { App06, Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";
import { ALICE_PUBLIC, BOB_PRIVATE, BOB_PUBLIC, KAT } from "./vectors.js";

const DM = "dm-ab";
/** The id of a key as the server hands it out. */
const keyId_ = (wire: string) => keyId(parseWireKey(wire)!);

function setting(...users: string[]) {
  const server = new FakeServer();
  server.dm(DM, users[0] ?? "alice", users[1] ?? "bob");
  return server;
}

describe("DM keys on one computer", () => {
  it("behaves as 0.6 against a server from before key backups", async () => {
    const server = setting("alice", "bob");
    server.legacy = true;
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const alice = await mac.signIn("alice");
    const bob = new App06(server, pc.idb, "bob");
    await bob.start();
    expect(alice.mode).toBe("legacy");
    // Its key is the install's, where 0.6 keeps it, and it is uploaded as 0.6 does.
    const identity = await readLegacyIdentity(mac.idb);
    expect(identity).not.toBeNull();
    expect(await keyId(identity!.publicKey)).toBe(await keyId(JSON.parse(atob(server.user("alice").current!))));
    const hello = await mac.send(DM, "bob", "hello from the new app");
    expect(await bob.read(hello, "alice")).toBe("hello from the new app");
    expect(await mac.read(await bob.send(DM, "alice", "hi back"), "bob")).toBe("hi back");
    // Nothing but the 0.6 routes was used, and nothing was asked of the person.
    expect(server.calls).toEqual(["alice:setPublicKey", "bob:setPublicKey"]);
    // The same computer back on 0.6.1 has the same key.
    const back = new App06(server, mac.idb, "alice");
    await back.start();
    expect(await back.read(hello, "bob")).toBe("hello from the new app");
  });

  for (const order of [["alice", "bob"], ["bob", "alice"]]) {
    for (const setUp of [[], ["alice"], ["bob"], ["alice", "bob"]]) {
      it(`keeps production's one message readable: ${order.join(" then ")} update, ${setUp.join(" and ") || "nobody"} set up`, async () => {
        // 2 users, 1 DM, 1 message sealed by 0.6.1, as in production on 2026-12-06.
        const server = setting("alice", "bob");
        const computers = { alice: new Computer(server, "Alice's"), bob: new Computer(server, "Bob's") };
        const apps = { alice: new App06(server, computers.alice.idb, "alice"), bob: new App06(server, computers.bob.idb, "bob") };
        await apps.alice.start();
        await apps.bob.start();
        const message = await apps.alice.send(DM, "bob", "the one message");
        for (const user of order as ("alice" | "bob")[]) {
          await computers[user].signIn(user);
          if (setUp.includes(user)) await computers[user].account.setUp(newVaultKey());
          await server.settle();
        }
        expect(await computers.alice.read(message, "bob")).toBe("the one message");
        expect(await computers.bob.read(message, "alice")).toBe("the one message");
        // And with one side back on 0.6.1, which never loses it either.
        await apps.bob.start();
        expect(await apps.bob.read(message, "alice")).toBe("the one message");
      });
    }
  }

  it("removes a computer: a new key and recovery key; it keeps what it read and opens nothing new", async () => {
    const server = setting("alice", "bob");
    const mac = new Computer(server, "Mac");
    const win = new Computer(server, "Windows");
    const old = new Computer(server, "Old laptop");
    const pc = new Computer(server, "Bob's PC");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [win, old]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await server.settle();
    const before = await pc.send(DM, "alice", "before the removal");
    const devices = await mac.account.devices();
    expect(devices.map((d) => d.name).sort()).toEqual(["Mac", "Old laptop", "Windows"]);
    expect(devices.find((d) => d.current)?.name).toBe("Mac");
    expect(devices.every((d) => d.lastSeen)).toBe(true);
    const oldId = devices.find((d) => d.name === "Old laptop")!.id;
    const keyBefore = server.user("alice").current;
    const laptopBackupKey = old.account.local!.backupKey!;

    await mac.account.prepareKeyChange();
    const newRecovery = mac.account.preparedVaultKey!;
    // It changes the account's key, so the server wants a fresh Athion approval: refused
    // without one, and nothing changes.
    await expect(mac.account.removeDevice(oldId)).rejects.toBeInstanceOf(ApprovalNeeded);
    expect(server.user("alice").current).toBe(keyBefore);
    const grant = server.approve("alice");
    await mac.account.removeDevice(oldId, grant);
    await server.settle();
    // An approval works once.
    const winId = devices.find((d) => d.name === "Windows")!.id;
    await expect(mac.account.removeDevice(winId, grant)).rejects.toBeInstanceOf(ApprovalNeeded);
    expect(server.user("alice").current).not.toBe(keyBefore);
    // Whatever the removed laptop runs, its backup key opens nothing written since, and no
    // copy of the new one is sealed for it.
    const backups = server.user("alice").backups;
    const latest = backups[backups.length - 1];
    const current = await keyId(JSON.parse(atob(latest.publicKey)));
    await expect(openRing(latest.data, fromBase64(laptopBackupKey), "alice", latest.version, current)).rejects.toThrow();
    expect(Object.keys(latest.deviceKeys)).not.toContain(oldId);
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Mac", "Windows"]);
    expect([...server.user("alice").devices.keys()]).not.toContain(oldId);
    // Windows got the new backup key through its device key, without the person doing anything.
    expect(win.account.mode).toBe("ready");
    // The removed laptop can't open the backup any more; it still reads what it could.
    expect(old.account.mode).toBe("locked");
    expect(await old.read(before, "bob")).toBe("before the removal");
    // Bob is told her key changed, and nothing is sealed for her until he accepts the new one:
    // not to her old key either, which the removed laptop still holds. Nor are earlier messages
    // re-shared meanwhile.
    expect([...pc.account.notices.keys()]).toEqual(["alice"]);
    const sent = server.messages.length;
    await expect(pc.send(DM, "alice", "too soon")).rejects.toThrow(/key changed/);
    await expect(pc.account.reshare(DM, "alice")).rejects.toThrow(/key changed/);
    expect(server.messages.length).toBe(sent);
    expect(await pc.account.acknowledge("alice", pc.account.notices.get("alice")!.contact.keyId)).toBe(true);
    const after = await pc.send(DM, "alice", "after the removal");
    expect(await old.read(after, "bob")).toBe(DECRYPTION_FAILED);
    for (const c of [mac, win]) expect(await c.read(after, "bob")).toBe("after the removal");
    await expect(old.send(DM, "bob", "still here?")).rejects.toThrow();
    // Its session was signed out with it (the server does; see dm_keys_test.rs): it signs in again.
    await old.signIn("alice");
    // The old recovery key no longer opens the backup.
    expect(await old.account.unlock(recovery)).toMatchObject({ ok: false, reason: "older" });
    // The new one brings the laptop back as a new computer.
    expect(await old.account.unlock(newRecovery)).toEqual({ ok: true });
    await server.settle();
    expect(await old.read(after, "bob")).toBe("after the removal");
    expect((await mac.account.devices()).length).toBe(3);
  });

  it("links a new computer from one already set up", async () => {
    const server = setting("alice", "bob");
    const mac = new Computer(server, "Mac");
    const fresh = new Computer(server, "New PC");
    const pc = new Computer(server, "Bob's PC");
    const vault = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(vault);
    await pc.signIn("bob");
    const message = await pc.send(DM, "alice", "before the new computer");
    await fresh.signIn("alice");
    expect(fresh.account.mode).toBe("locked");
    expect(await fresh.read(message, "bob")).toBe("[encrypted message - key unavailable]");

    // Signing in with the password there opens the vault: its key unlocks the computer.
    expect(await fresh.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    expect(fresh.account.mode).toBe("ready");
    expect(await fresh.read(message, "bob")).toBe("before the new computer");
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Mac", "New PC"]);
    // Nothing changed for Bob.
    expect([...pc.account.notices.keys()]).toEqual([]);
  });

  it("tells an older vault key from a wrong one, and a computer with the older keys merges them back", async () => {
    const server = setting("alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await pc.signIn("bob");
    const first = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(first);
    const early = await mac.send(DM, "bob", "under her first key");
    // She loses everything and starts over on a new computer.
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    await laptop.account.prepareKeyChange();
    const second = laptop.account.preparedVaultKey!;
    await laptop.account.startOver(server.approve("alice"));
    await server.settle();
    expect(await laptop.read(early, "bob")).toBe(DECRYPTION_FAILED);
    // Elsewhere, the first key is recognised as replaced, not as a typo.
    const other = new Computer(server, "Other");
    await other.signIn("alice");
    const result = await other.account.unlock(first);
    expect(result).toMatchObject({ ok: false, reason: "older" });
    expect(result.ok === false && result.replacedAt).toBeTruthy();
    expect(await other.account.unlock(newVaultKey())).toEqual({ ok: false, reason: "mismatch" });
    expect(await other.account.unlock("12345 67890")).toEqual({ ok: false, reason: "format" });
    // The old Mac was signed out by the start over; signed in again and unlocked with the
    // current key, it merges back too.
    await mac.signIn("alice");
    expect(await mac.account.unlock(second)).toEqual({ ok: true });
    expect(await mac.read(early, "bob")).toBe("under her first key");
  });

  it("starting over signs out the account's other computers and old apps; removing one doesn't sign out the rest", async () => {
    const server = setting("alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    const old = new Computer(server, "Old PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await pc.signIn("bob");
    await old.signIn("alice");
    const oldApp = server.apiFor("alice"); // a 0.6 install: never joined the account's keys
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    await laptop.account.prepareKeyChange();
    const key = laptop.account.preparedVaultKey!;
    await laptop.account.startOver(server.approve("alice"));
    await server.settle();
    const refused = (p: Promise<unknown>) => p.then(() => null, (e: { status?: number }) => e.status ?? "error");
    expect({
      mac: await refused(mac.api.listDevices()),
      old: await refused(old.api.listDevices()),
      oldApp: await refused(oldApp.getPublicKey("bob")),
      laptop: await refused(laptop.api.listDevices()),
      bob: await refused(pc.api.listDevices()),
    }).toEqual({ mac: 401, old: 401, oldApp: 401, laptop: null, bob: null });
    // Removing a computer signs out that one only (the real server: dm_keys_test.rs), no one else.
    const signedInAgain = [new Computer(server, "Mac"), new Computer(server, "Old PC")];
    for (const computer of signedInAgain) {
      await computer.signIn("alice");
      expect(await computer.account.unlock(key)).toEqual({ ok: true });
    }
    await laptop.account.removeDevice(signedInAgain[1].account.local!.deviceId, server.approve("alice"));
    expect({ mac: await refused(signedInAgain[0].api.listDevices()), laptop: await refused(laptop.api.listDevices()) })
      .toEqual({ mac: null, laptop: null });
  });

  it("removes a computer with the new key its approval names, and only that computer", async () => {
    const server = setting("alice", "bob");
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await laptop.signIn("alice");
    await laptop.account.unlock(recovery);
    await server.settle();
    const laptopId = laptop.account.local!.deviceId;
    // The key is made before the approval, which names it and the computer.
    const keyId = await mac.account.prepareKeyChange();
    expect(await mac.account.prepareKeyChange()).toBe(keyId);
    const forAnother = server.approve("alice", { action: "remove", deviceId: "another-computer", keyId });
    await expect(mac.account.removeDevice(laptopId, forAnother)).rejects.toBeInstanceOf(ApprovalNeeded);
    const forAnotherKey = server.approve("alice", { action: "remove", deviceId: laptopId, keyId: "k".repeat(43) });
    await expect(mac.account.removeDevice(laptopId, forAnotherKey)).rejects.toBeInstanceOf(ApprovalNeeded);
    await mac.account.removeDevice(laptopId, server.approve("alice", { action: "remove", deviceId: laptopId, keyId }));
    expect(await keyId_(server.user("alice").current!)).toBe(keyId);
    // Used up: the next change makes a new key.
    expect(await mac.account.prepareKeyChange()).not.toBe(keyId);
  });

  it("reads re-shared conversation keys in the known format", async () => {
    // Bob's computer holds the known-answer key; Alice re-shared two earlier conversation keys.
    const server = setting("user-alice", "bob");
    server.user("user-alice").current = toWireKey(ALICE_PUBLIC);
    server.user("user-alice").history.set(toWireKey(ALICE_PUBLIC), { firstSeen: "", lastSeen: "" });
    server.dms.set("dm-known-answer", ["user-alice", "bob"]);
    const pc = new Computer(server, "Bob's PC");
    const local = await loadAccount(pc.idb, "bob");
    await saveAccount(pc.idb, { ...local, installKey: { publicKey: BOB_PUBLIC, privateKey: BOB_PRIVATE, addedAt: "" } });
    await pc.signIn("bob");
    server.shares.push({ id: "s1", dmChannelId: "dm-known-answer", senderId: "user-alice", recipientId: "bob", data: KAT.reshare, createdAt: "" });
    const message = { id: "m", dmChannelId: "dm-known-answer", senderId: "user-alice", ciphertext: KAT.sharedKeyMessage, mlsEpoch: 1, createdAt: "2026-12-06T00:00:00Z" };
    expect(await pc.read(message, "user-alice")).toBe(DECRYPTION_FAILED);
    expect(await pc.account.receiveShares("dm-known-answer", "user-alice")).toBe(true);
    expect(await pc.read(message, "user-alice")).toBe("sent long ago");
    // A share from someone else in name only is not taken.
    server.shares.push({ id: "s2", dmChannelId: "dm-known-answer", senderId: "mallory", recipientId: "bob", data: KAT.reshare, createdAt: "" });
    expect(await pc.account.receiveShares("dm-known-answer", "user-alice")).toBe(false);
    expect(await keyId(BOB_PUBLIC)).toBe(KAT.bobKeyId);
  });

  it("never shows a DM as text: the server could make one up, dated whenever it likes", async () => {
    const server = setting("alice", "bob");
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    const text = toBase64(new TextEncoder().encode("from February, before encryption"));
    const old = { id: "m0", dmChannelId: DM, senderId: "bob", ciphertext: text, mlsEpoch: 0, createdAt: "2026-02-03T10:00:00.000000+00:00" };
    expect(await mac.read(old, "bob")).toBe(DECRYPTION_FAILED);
    expect(await mac.read({ ...old, createdAt: "2026-12-01T10:00:00Z" }, "bob")).toBe(DECRYPTION_FAILED);
  });

  it("fetches people's keys again on Retry", async () => {
    const server = setting("alice", "bob");
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    const bob = new App06(server, new IDBFactory(), "bob");
    await bob.start();
    expect(await mac.read(await bob.send(DM, "alice", "first"), "bob")).toBe("first");
    // Bob reinstalls while her connection is down: the key change never reaches her.
    mac.goOffline();
    const reinstalled = new App06(server, new IDBFactory(), "bob");
    await reinstalled.start();
    const fresh = await reinstalled.send(DM, "alice", "from the new install");
    expect(await mac.read(fresh, "bob")).toBe(DECRYPTION_FAILED);
    mac.account.clearCaches();
    expect(await mac.read(fresh, "bob")).toBe("from the new install");
  });

  it("gives each account on a computer its own keys", async () => {
    const server = setting("alice", "bob");
    server.dm("dm-ac", "alice", "carol");
    const shared = new Computer(server, "Family computer");
    // On 0.6.1 the install's one key was whoever's signed in.
    await new App06(server, shared.idb, "alice").start();
    const legacy = await readLegacyIdentity(shared.idb);
    const alice = await shared.signIn("alice");
    const aliceKey = await keyId(JSON.parse(atob(server.user("alice").current!)));
    expect(aliceKey).toBe(await keyId(legacy!.publicKey));
    expect(alice.mode).toBe("unset");
    const carol = await shared.signIn("carol");
    const carolKey = await keyId(JSON.parse(atob(server.user("carol").current!)));
    expect(carolKey).not.toBe(aliceKey);
    expect(carol.local?.installKey && (await keyId(carol.local.installKey.publicKey))).toBe(carolKey);
    // Signing back in, Alice still has hers.
    await shared.signIn("alice");
    expect(await keyId(shared.account.local!.installKey!.publicKey)).toBe(aliceKey);
  });

  it("warns about a set-up contact's new key only, and remembers it once accepted", async () => {
    const server = setting("alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await pc.signIn("bob");
    await mac.send(DM, "bob", "first sighting");
    // Bob's install key changing before he set up (a reinstall, 0.6-style) is not a warning.
    pc.clearData();
    await pc.signIn("bob");
    await server.settle();
    expect(mac.account.notices.size).toBe(0);
    await pc.account.setUp(newVaultKey());
    await server.settle();
    expect(mac.account.notices.size).toBe(0);
    // Once set up, a change is: he lost everything and started over.
    pc.clearData();
    await pc.signIn("bob");
    await pc.account.startOver(server.approve("bob"));
    await server.settle();
    expect([...mac.account.notices.keys()]).toEqual(["bob"]);
    await mac.account.acknowledge("bob");
    expect(mac.account.notices.size).toBe(0);
    // Accepted on the Mac, it is accepted for her: her next computer doesn't warn again.
    const recovery = newVaultKey();
    await mac.account.setUp(recovery);
    const win = new Computer(server, "Windows");
    await win.signIn("alice");
    await win.account.unlock(recovery);
    await win.send(DM, "bob", "from Windows");
    expect(win.account.notices.size).toBe(0);
  });

  it("merges two computers writing the backup at once", async () => {
    const server = setting("alice", "bob");
    server.dm("dm-ac", "alice", "carol");
    const mac = new Computer(server, "Mac");
    const win = new Computer(server, "Windows");
    const recovery = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    await win.signIn("alice");
    await win.account.unlock(recovery);
    await server.settle();
    // Bob and Carol set up while her computers are offline. Then the Mac writes to Bob and
    // Windows to Carol: each meets one person and writes them down, both having read the same
    // version. Offline, neither hears of the other's write: only the losing write's 409, read
    // again and merged, gets both people into the backup.
    mac.goOffline();
    win.goOffline();
    for (const user of ["bob", "carol"]) {
      const c = new Computer(server, user);
      await c.signIn(user);
      await c.account.setUp(newVaultKey());
    }
    server.holdWrites("alice");
    await Promise.all([mac.send(DM, "bob", "hi bob"), win.send("dm-ac", "carol", "hi carol")]);
    await server.writesWaiting(2);
    server.releaseWrites();
    // Setting up and unlocking wrote two; the race three: the winner, the loser's 409, its retry.
    await vi.waitFor(() => expect(server.calls.filter((c) => c === "alice:putKeyBackup").length).toBe(5));
    await server.settle();
    expect(server.conflicts).toBe(1);
    const latest = server.user("alice").backups.length;
    const last = [mac, win].find((c) => c.account.local?.version === latest)!;
    expect(Object.keys(last.account.ring!.contacts).sort()).toEqual(["bob", "carol"]);
    // Back online, the other one takes the merged version.
    for (const c of [mac, win]) {
      c.goOnline();
      await c.account.start();
      expect(Object.keys(c.account.ring!.contacts).sort()).toEqual(["bob", "carol"]);
    }
  });

  it("a new computer the server refused as one too many today claims its session again before it writes, once the password is entered on it", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const V = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(V);
    // Ten new computers joined today: the server refuses the laptop's claim (crates/server keys.rs
    // touch_device, 429), until its session proves the password (entering it to unlock does).
    let refuse = true;
    const claims: string[] = [];
    const apiFor = server.apiFor.bind(server);
    server.apiFor = (userId: string) => {
      const api = apiFor(userId);
      return {
        ...api,
        touchDevice: async (id: string, claim?: DeviceClaim) => {
          claims.push(id);
          if (refuse) throw new ApiError(429, { error: "busy" });
          return api.touchDevice(id, claim);
        },
      };
    };
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(claims).toHaveLength(1);
    // Still refused: unlocking says why, and writes nothing.
    await expect(laptop.account.unlock(V)).rejects.toThrow(/Too many new computers/);
    expect(claims).toHaveLength(2);
    refuse = false;
    expect(await laptop.account.unlock(V)).toEqual({ ok: true });
    expect(claims).toHaveLength(3);
    server.apiFor = apiFor;
    await server.settle();
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Laptop", "Mac"]);
  });
});
