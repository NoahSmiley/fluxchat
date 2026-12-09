// Ids a version, the server or a message names, as the records here are keyed by (docs/E2EE.md,
// "Ids"): a computer, a person or a conversation named `constructor`, `toString` or `__proto__` is
// only ever its own entry, never what every object has, so the desktop and the phone read every
// version the same way. The server takes a computer's id only as the apps make it (16 characters of
// base64url, keys.rs valid_device_id), but a ring is sealed, and the server names people and DMs.
import { describe, expect, it } from "vitest";
import { newVaultKey } from "@/lib/password/vault.js";
import { fromBase64, generateDeviceKey, generateSigningKey, keyId, own, parseWireKey, setOwn, sign, toBase64 } from "../primitives.js";
import { deviceStatement, mergeContacts, mergeConversationKeys, openRing, sealForDevice, sealRing, type ContactKey, type Ring, type RingDevice } from "../ring.js";
import { writeFields } from "../versions.js";
import { Computer, rewrite } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const NAMES = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];
const isOwn = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);
const idOf = (wire: string) => keyId(parseWireKey(wire)!);
const entry = (keyId: string, seenAt: string): ContactKey => ({ keyId, publicKey: "wire", setUp: true, seenAt });

describe("a record keyed by ids", () => {
  it("finds only its own entries, and keeps every id as one, __proto__ included", () => {
    const record: Record<string, string> = {};
    for (const name of NAMES) expect(own(record, name)).toBeUndefined();
    expect(own(record, null)).toBeUndefined();
    expect(own(null, "constructor")).toBeUndefined();
    for (const name of NAMES) setOwn(record, name, `for ${name}`);
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    for (const name of NAMES) expect(own(record, name)).toBe(`for ${name}`);
    // As it is stored and backed up: an entry like any other.
    const again = JSON.parse(JSON.stringify(record)) as Record<string, string>;
    for (const name of NAMES) expect(own(again, name)).toBe(`for ${name}`);
  });

  it("merges people and conversations under any id, as their own entries", () => {
    const a = Object.fromEntries(NAMES.map((name) => [name, entry(`a-${name}`, "2026-01-01T00:00:00.000Z")]));
    const b = Object.fromEntries(NAMES.map((name) => [name, entry(`b-${name}`, "2026-01-02T00:00:00.000Z")]));
    for (const merged of [mergeContacts(a, b), mergeContacts({}, b), mergeContacts(b, {})]) {
      expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
      for (const name of NAMES) expect(isOwn(merged, name) && merged[name].keyId).toBe(`b-${name}`);
    }
    // One side alone: never the other's built-ins.
    const one = mergeContacts({}, { someone: entry("k", "2026-01-01T00:00:00.000Z") });
    for (const name of NAMES) expect(own(one, name)).toBeUndefined();

    const key = (n: number) => toBase64(new Uint8Array(32).fill(n));
    const keys = mergeConversationKeys({ constructor: [key(1)] }, Object.fromEntries([["__proto__", [key(2)]], ["constructor", [key(3)]], ["toString", [key(4)]]]));
    expect(Object.getPrototypeOf(keys)).toBe(Object.prototype);
    expect([own(keys, "constructor"), own(keys, "__proto__"), own(keys, "toString")]).toEqual([[key(1), key(3)], [key(2)], [key(4)]]);
  });
});

describe("ids every object has", () => {
  it("a version listing computers named constructor, __proto__, toString: none is taken in, on a walk or a first look, and none is sealed for", async () => {
    const server = new FakeServer();
    server.dm("dm-ab", "alice", "bob");
    const vault = newVaultKey();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(vault);
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    // Each signed by itself, as a computer writing itself in would be; the backup key sealed for none.
    const planted: RingDevice[] = [];
    for (const id of ["constructor", "__proto__", "toString"]) {
      const signing = await generateSigningKey();
      const keys = { id, publicKey: (await generateDeviceKey()).publicKey, signingKey: signing.publicKey };
      planted.push({ ...keys, name: "Mac", platform: "macOS", fingerprint: null, addedAt: new Date().toISOString(), proof: await sign(signing.privateKey, deviceStatement("alice", keys)) });
    }
    const backupKey = fromBase64(laptop.account.local!.backupKey!);
    const latest = (await laptop.api.getKeyBackup()).backup!;
    const ring: Ring = { ...laptop.account.ring!, devices: [...laptop.account.ring!.devices, ...planted] };
    const version = latest.version + 1;
    const deviceKeys: Record<string, string> = {};
    for (const d of laptop.account.ring!.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
    server.inject("alice", {
      publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version), writer: null, signature: null,
    }, (await writeFields(backupKey, null, "alice")).writeVerifier);
    await mac.idle();

    const win = new Computer(server, "Windows");
    await win.signIn("alice");
    expect(await win.account.unlock(vault)).toEqual({ ok: true });
    await win.idle();
    for (const c of [mac, win]) {
      expect(c.account.alert).toBe("tampered");
      expect((await c.account.devices()).map((d) => d.name).sort()).toEqual(["Laptop", "Mac", "Windows"]);
      const known = c.account.local!.knownDevices ?? {};
      expect(Object.getPrototypeOf(known)).toBe(Object.prototype);
      for (const d of planted) expect(isOwn(known, d.id)).toBe(false);
    }
    // What the Mac writes next lists none of them, and seals the backup key for none.
    await rewrite(mac);
    const backups = server.user("alice").backups;
    const newest = backups[backups.length - 1];
    const written = await openRing(newest.data, fromBase64(mac.account.local!.backupKey!), "alice", newest.version, await idOf(newest.publicKey));
    expect(written.devices.map((d) => d.name).sort()).toEqual(["Laptop", "Mac", "Windows"]);
    for (const d of planted) expect(isOwn(newest.deviceKeys, d.id)).toBe(false);
  });

  it("people named constructor, __proto__ and toString: each is kept as their own, written, taken by a computer joining, and read and sent to there", async () => {
    const server = new FakeServer();
    const people = ["constructor", "__proto__", "toString"];
    for (const who of people) server.dm(`dm-${people.indexOf(who)}`, "alice", who);
    const vault = newVaultKey();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(vault);
    const theirs = new Map<string, Computer>();
    for (const who of people) {
      const pc = new Computer(server, `${who}'s PC`);
      await pc.signIn(who);
      await pc.account.setUp(newVaultKey());
      theirs.set(who, pc);
    }
    const replies = [];
    for (const [i, who] of people.entries()) {
      await mac.send(`dm-${i}`, who, `hi ${who}`);
      replies.push(await theirs.get(who)!.send(`dm-${i}`, "alice", `hi from ${who}`));
    }
    for (const [i, who] of people.entries()) expect(await mac.read(replies[i], who)).toBe(`hi from ${who}`);
    await mac.idle();
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(vault)).toEqual({ ok: true });
    await laptop.idle();
    for (const c of [mac, laptop]) {
      const contacts = c.account.ring!.contacts;
      expect(Object.getPrototypeOf(contacts)).toBe(Object.prototype);
      for (const who of people) expect(isOwn(contacts, who) && contacts[who].keyId).toBe(await idOf(server.user(who).current!));
      expect(c.account.alert).toBeNull();
    }
    for (const [i, who] of people.entries()) {
      expect(await laptop.read(replies[i], who)).toBe(`hi from ${who}`);
      expect(await theirs.get(who)!.read(await laptop.send(`dm-${i}`, who, `from the laptop to ${who}`), "alice")).toBe(`from the laptop to ${who}`);
    }
  });
});
