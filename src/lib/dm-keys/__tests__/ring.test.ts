import { describe, expect, it } from "vitest";
import { exportPair, generateEcdhPair, importPrivate, toBase64 } from "../primitives.js";
import {
  addKeys, after, emptyRing, mergeContacts, MAX_CONVERSATION_KEYS, mergeConversationKeys, mergeRings, newStoredKey, openForDevice, openRing, sealForDevice,
  sealRing, storedKeyId, type ContactKey, type Ring,
} from "../ring.js";

/** Conversation keys: base64 of 32 bytes. */
const [K1, K2, K3] = [1, 2, 3].map((n) => toBase64(new Uint8Array(32).fill(n)));

async function ring(): Promise<Ring> {
  const key = await newStoredKey();
  return emptyRing("user-1", key, await storedKeyId(key));
}

const contact = (keyId: string, seenAt: string): ContactKey => ({ keyId, publicKey: "wire", setUp: true, seenAt });

describe("key backup", () => {
  it("opens what it sealed, for that account, version and current key only", async () => {
    const r = await ring();
    const backupKey = crypto.getRandomValues(new Uint8Array(32));
    const data = await sealRing(r, backupKey, 7);
    expect(await openRing(data, backupKey, "user-1", 7, r.current)).toEqual(r);

    const other = crypto.getRandomValues(new Uint8Array(32));
    await expect(openRing(data, other, "user-1", 7, r.current)).rejects.toThrow();
    // A server serving an older version as a newer one, another account's ring, or a current key that isn't the ring's.
    await expect(openRing(data, backupKey, "user-1", 8, r.current)).rejects.toThrow();
    await expect(openRing(data, backupKey, "user-2", 7, r.current)).rejects.toThrow();
    await expect(openRing(data, backupKey, "user-1", 7, "someone-elses-key")).rejects.toThrow();
  });

  it("seals the backup key for each computer's device key alone", async () => {
    const device = await exportPair(await generateEcdhPair());
    const stranger = await exportPair(await generateEcdhPair());
    const backupKey = crypto.getRandomValues(new Uint8Array(32));
    const sealed = await sealForDevice(backupKey, { id: "d1", publicKey: device.publicKey }, "user-1", 3);
    expect([...(await openForDevice(sealed, await importPrivate(device.privateKey), "user-1", "d1", 3))]).toEqual([...backupKey]);
    await expect(openForDevice(sealed, await importPrivate(stranger.privateKey), "user-1", "d1", 3)).rejects.toThrow();
    await expect(openForDevice(sealed, await importPrivate(device.privateKey), "user-1", "d1", 4)).rejects.toThrow();
  });

  it("orders sightings of a person: a new one always comes after the one it replaces; a tie goes to set up", () => {
    const at = "2026-12-06T12:00:00.000Z";
    const notSetUp = { ...contact("k1", at), setUp: false };
    const setUp = { ...contact("k1", at), setUp: true };
    // Two sightings in the same millisecond: set up is one way, whichever side it comes from.
    expect(mergeContacts({ bob: notSetUp }, { bob: setUp }).bob.setUp).toBe(true);
    expect(mergeContacts({ bob: setUp }, { bob: notSetUp }).bob.setUp).toBe(true);
    // A sighting stamped right after another, in the same millisecond or one "from the future",
    // still sorts after it.
    const future = contact("k1", "2999-01-01T00:00:00.000Z");
    expect(after(future) > future.seenAt).toBe(true);
    expect(after(undefined) <= new Date(Date.now() + 1000).toISOString()).toBe(true);
    // A sighting dated in the future (planted to win every merge) loses to the one kept.
    const planted = { ...contact("k9", "2099-01-01T00:00:00.000Z"), setUp: true };
    expect(mergeContacts({ bob: setUp }, { bob: planted }).bob.keyId).toBe("k1");
    expect(mergeContacts({ bob: planted }, { bob: setUp }).bob.keyId).toBe("k1");
    expect(mergeContacts({ bob: planted }, {})).toEqual({});
  });

  it("merges keys, people and re-shared keys, and never brings a removed computer back", async () => {
    const base = await ring();
    const older = await newStoredKey();
    const device = (id: string) => ({ id, name: id, platform: "macOS", fingerprint: null, publicKey: {}, addedAt: "" });
    const withDevices: Ring = {
      ...base,
      devices: [device("mac"), device("pc")],
      contacts: { bob: contact("b1", "2026-01-01"), carol: contact("c2", "2026-03-01") },
      conversationKeys: { dm1: [K1] },
    };
    const merged = await mergeRings(withDevices, {
      keys: [older, base.keys[0]],
      contacts: { bob: contact("b2", "2026-02-01"), carol: contact("c1", "2026-02-01"), dave: contact("d1", "2026-01-01") },
      // Only AES-256 keys are kept: a share's junk goes nowhere.
      conversationKeys: { dm1: [K1, K2, "AAAA"], dm2: [K3, 5 as unknown as string] },
      removedDevices: ["pc"],
    });
    expect(merged.keys.length).toBe(2);
    expect(merged.current).toBe(base.current);
    expect(merged.devices.map((d) => d.id)).toEqual(["mac"]);
    expect(merged.removedDevices).toEqual(["pc"]);
    // The later sighting wins.
    expect(merged.contacts.bob.keyId).toBe("b2");
    expect(merged.contacts.carol.keyId).toBe("c2");
    expect(merged.contacts.dave.keyId).toBe("d1");
    expect(merged.conversationKeys).toEqual({ dm1: [K1, K2], dm2: [K3] });
    // And only so many per conversation.
    const many = Array.from({ length: MAX_CONVERSATION_KEYS + 10 }, (_, i) => toBase64(new Uint8Array(32).fill(i % 256).map((b, j) => (j === 0 ? i >> 8 : b))));
    expect(mergeConversationKeys({}, { dm1: many }).dm1.length).toBe(MAX_CONVERSATION_KEYS);

    // Merging the same again changes nothing.
    expect(await addKeys(merged, [older])).toBe(merged);
  });
});
