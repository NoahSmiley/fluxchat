import { describe, expect, it } from "vitest";
import { exportPair, generateEcdhPair } from "../primitives.js";
import {
  addKeys, emptyRing, mergeRings, newStoredKey, openForDevice, openRing, sealForDevice, sealRing, storedKeyId, type ContactKey, type Ring,
} from "../ring.js";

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
    expect([...(await openForDevice(sealed, device.privateKey, "user-1", "d1", 3))]).toEqual([...backupKey]);
    await expect(openForDevice(sealed, stranger.privateKey, "user-1", "d1", 3)).rejects.toThrow();
    await expect(openForDevice(sealed, device.privateKey, "user-1", "d1", 4)).rejects.toThrow();
  });

  it("merges keys, people and re-shared keys, and never brings a removed computer back", async () => {
    const base = await ring();
    const older = await newStoredKey();
    const device = (id: string) => ({ id, name: id, platform: "macOS", fingerprint: null, publicKey: {}, addedAt: "" });
    const withDevices: Ring = {
      ...base,
      devices: [device("mac"), device("pc")],
      contacts: { bob: contact("b1", "2026-01-01"), carol: contact("c2", "2026-03-01") },
      conversationKeys: { dm1: ["k1"] },
    };
    const merged = await mergeRings(withDevices, {
      keys: [older, base.keys[0]],
      contacts: { bob: contact("b2", "2026-02-01"), carol: contact("c1", "2026-02-01"), dave: contact("d1", "2026-01-01") },
      conversationKeys: { dm1: ["k1", "k2"], dm2: ["k3"] },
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
    expect(merged.conversationKeys).toEqual({ dm1: ["k1", "k2"], dm2: ["k3"] });

    // Merging the same again changes nothing.
    expect(await addKeys(merged, [older])).toBe(merged);
  });
});
