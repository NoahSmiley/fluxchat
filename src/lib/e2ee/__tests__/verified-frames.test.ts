// What a screen room may show (src/lib/e2ee/verified-frames.ts), and the key provider destroying
// the keys nobody in the group may use any more (src/lib/e2ee/livekit-keys.ts).
import { describe, expect, it, vi } from "vitest";
import { KeyProviderEvent } from "livekit-client";
import { screenSenderOf } from "@/stores/voice/stream-identity.js";
import { FluxKeyProvider } from "../livekit-keys";
import { VerifiedFrames } from "../verified-frames";
import { DECRYPTED_MESSAGE } from "../worker-patch";

function frames() {
  return new VerifiedFrames(screenSenderOf);
}

/** The group at `epoch` with `live` epochs (at rest: just `epoch`). */
function group(epoch: number, members: string[], live: number[] = [epoch]) {
  return { epoch, members, liveEpochs: live };
}

describe("verified frames", () => {
  it("shows a track only once it decrypts, from a member, under a live epoch's key", () => {
    const v = frames();
    v.noteDecrypted("bob", "T1", 5);
    // No group yet: nothing.
    expect(v.isVerified("bob", "T1")).toBe(false);
    v.setGroup(group(5, ["me", "bob"]));
    expect(v.isVerified("bob", "T1")).toBe(true);
    // A track that never decrypted, or someone else's frames on it.
    expect(v.isVerified("bob", "T2")).toBe(false);
    expect(v.isVerified("carol", "T1")).toBe(false);
    // A change going round: 5 executed, 6 entered; both count.
    v.setGroup(group(6, ["me", "bob"], [5, 6]));
    expect(v.isVerified("bob", "T1")).toBe(true);
    // 6 executed and 5 retired: 5's frames no longer count, whatever the epoch before was.
    v.setGroup(group(6, ["me", "bob"]));
    expect(v.isVerified("bob", "T1")).toBe(false);
    v.noteDecrypted("bob", "T1", 6);
    expect(v.isVerified("bob", "T1")).toBe(true);
    // The ring wraps at 16: epoch 16's key sits at 0.
    v.setGroup(group(16, ["me", "bob"], [15, 16]));
    v.noteDecrypted("bob", "T1", 0);
    expect(v.isVerified("bob", "T1")).toBe(true);
    // Out of the group: nothing they send counts.
    v.setGroup(group(17, ["me"], [16, 17]));
    v.noteDecrypted("bob", "T1", 1);
    expect(v.isVerified("bob", "T1")).toBe(false);
    v.setGroup(null);
    expect(v.isMember("me")).toBe(false);
  });

  it("takes a member's native stream as theirs, never a viewer identity", () => {
    const v = frames();
    v.setGroup(group(0, ["bob"]));
    v.noteDecrypted("bob-stream", "S", 0);
    v.noteDecrypted("bob-viewer", "V", 0);
    expect(v.isVerified("bob-stream", "S")).toBe(true);
    expect(v.isMember("bob-viewer")).toBe(false);
    expect(v.isVerified("bob-viewer", "V")).toBe(false);
  });

  it("hears the worker, and only its decrypted reports", () => {
    const v = frames();
    v.setGroup(group(2, ["bob"]));
    let listener: ((event: { data: unknown }) => void) | null = null;
    v.watch({ addEventListener: (_type: string, l: unknown) => (listener = l as typeof listener) } as unknown as Worker);
    const changed = vi.fn();
    v.subscribe(changed);
    listener!({ data: { kind: "enable", data: { participantIdentity: "bob" } } });
    listener!({ data: { kind: DECRYPTED_MESSAGE, data: { participantIdentity: "bob", trackId: 7, keyIndex: 2 } } });
    expect(changed).not.toHaveBeenCalled();
    listener!({ data: { kind: DECRYPTED_MESSAGE, data: { participantIdentity: "bob", trackId: "T", keyIndex: 2 } } });
    expect(v.isVerified("bob", "T")).toBe(true);
    // The same again changes nothing; forgetting the track does.
    listener!({ data: { kind: DECRYPTED_MESSAGE, data: { participantIdentity: "bob", trackId: "T", keyIndex: 2 } } });
    expect(changed).toHaveBeenCalledTimes(1);
    v.forgetTrack("T");
    expect(v.isVerified("bob", "T")).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

/** The material is imported non-extractable: keys are told apart by what each derives. */
async function fingerprint(material: CryptoKey): Promise<string> {
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: new Uint8Array(1), iterations: 1, hash: "SHA-256" }, material, 64);
  return Buffer.from(bits).toString("hex");
}

async function fingerprintOf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return fingerprint(await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveBits"]));
}

/** Every key the provider hands LiveKit, in the order it does: identity, index, which key. */
async function recording(provider: FluxKeyProvider) {
  const set: { identity: string; index: number; key: string }[] = [];
  const pending: Promise<void>[] = [];
  provider.on(KeyProviderEvent.SetKey, (info: { participantIdentity?: string; keyIndex?: number; key: CryptoKey }) => {
    const entry = { identity: info.participantIdentity!, index: info.keyIndex!, key: "" };
    set.push(entry);
    pending.push(fingerprint(info.key).then((key) => void (entry.key = key)));
  });
  return { set, settled: () => Promise.all(pending) };
}

describe("the screen room's keys", () => {
  const key = (byte: number) => new Uint8Array(32).fill(byte);

  it("overwrites every slot of someone who left, and a member's slots outside the live epochs", async () => {
    const provider = new FluxKeyProvider();
    const { set, settled } = await recording(provider);
    await provider.setKey("bob", 1, key(1));
    await provider.setKey("bob", 2, key(2));
    await provider.setKey("bob", 3, key(3));
    await provider.setKey("carol", 3, key(4));
    await settled();
    const real = new Set(set.map((s) => s.key));
    set.length = 0;

    // Epoch 3 entered without carol, 2 still executed: all 16 of hers go, and bob's key at 1.
    await provider.retain([2, 3], ["me", "bob"]);
    await settled();
    expect(set.filter((s) => s.identity === "carol").map((s) => s.index)).toEqual([...Array(16).keys()]);
    expect(set.filter((s) => s.identity === "bob").map((s) => s.index)).toEqual([1]);
    // Random bytes, none of them a key anyone was given.
    expect(set.every((s) => !real.has(s.key))).toBe(true);
    expect(new Set(set.map((s) => s.key)).size).toBe(set.length);
    expect(provider.holders()).toEqual(["bob"]);
  });

  it("keeps two slots while a change goes round and one at rest, so a departed member can't forge under the old one", async () => {
    const provider = new FluxKeyProvider();
    const { set, settled } = await recording(provider);
    await provider.setKey("bob", 5, key(5));
    await provider.setKey("bob", 6, key(6));
    // carol left at 6: 5 (which she knows) and 6 are live until 6 is executed and 5 retires.
    await provider.retain([5, 6], ["me", "bob"]);
    await settled();
    expect(set.filter((s) => s.index === 5)).toHaveLength(1);
    await provider.retain([6], ["me", "bob"]);
    await settled();
    const atFive = set.filter((s) => s.identity === "bob" && s.index === 5);
    expect(atFive).toHaveLength(2);
    expect(atFive[1].key).not.toBe(await fingerprintOf(key(5)));
    expect(set.filter((s) => s.index === 6)).toHaveLength(1);
  });

  it("keeps the order keys were asked for, so a key given after an overwrite stands", async () => {
    const provider = new FluxKeyProvider();
    const { set, settled } = await recording(provider);
    await provider.setKey("carol", 5, key(5));
    // carol leaves and is back at once: the overwrite, then her new key, in that order.
    const leaving = provider.retain([6], ["me"]);
    const back = provider.setKey("carol", 7, key(7));
    await Promise.all([leaving, back]);
    await settled();
    // Her old key's slot was overwritten, and the last word on slot 7 is her new key.
    const atFive = set.filter((s) => s.identity === "carol" && s.index === 5);
    expect(atFive).toHaveLength(2);
    expect(atFive[1].key).not.toBe(await fingerprintOf(key(5)));
    expect(set[set.length - 1]).toEqual({ identity: "carol", index: 7, key: await fingerprintOf(key(7)) });
    expect(provider.holders()).toEqual(["carol"]);
  });

  it("refuses keys of the wrong size or index without touching anything", async () => {
    const provider = new FluxKeyProvider();
    await expect(provider.setKey("bob", 16, key(1))).rejects.toThrow(RangeError);
    await expect(provider.setKey("bob", 0, new Uint8Array(16))).rejects.toThrow(RangeError);
    expect(provider.holders()).toEqual([]);
  });
});
