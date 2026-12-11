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

/**
 * The material is imported non-extractable: keys are told apart by what each derives, and by how
 * the worker would derive from it (a member's key is PBKDF2 material, an overwrite HKDF).
 */
async function fingerprint(material: CryptoKey): Promise<string> {
  const algorithm = material.algorithm.name;
  const params =
    algorithm === "HKDF"
      ? { name: "HKDF", salt: new Uint8Array(1), info: new Uint8Array(0), hash: "SHA-256" }
      : { name: "PBKDF2", salt: new Uint8Array(1), iterations: 1, hash: "SHA-256" };
  const bits = await crypto.subtle.deriveBits(params, material, 64);
  return `${algorithm}:${Buffer.from(bits).toString("hex")}`;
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
    // Random bytes, none of them a key anyone was given, as HKDF material: the worker derives the
    // slot's key from it at once, where PBKDF2 takes it 13 ms each in the macOS webview.
    expect(set.every((s) => !real.has(s.key))).toBe(true);
    expect(set.every((s) => s.key.startsWith("HKDF:"))).toBe(true);
    expect([...real].every((k) => k.startsWith("PBKDF2:"))).toBe(true);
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

  // livekit-client's E2EE manager hands its worker each key as it is set, and asks for every key
  // again (`getKeys`) when its worker starts, whenever a track is published and whenever the room
  // connects. Each one handed over costs the worker a PBKDF2 derivation (13 ms of the macOS
  // webview's CPU, 6 ms of Chromium's), one after another: going live in a call of two asked for 64.
  it("hands each key to LiveKit's worker once, however often its manager asks", async () => {
    const provider = new FluxKeyProvider();
    // Keys from before the room's manager took the provider on: no worker has them yet.
    await provider.setKey("bob", 1, key(1));
    await provider.setKey("carol", 1, key(2));
    const { set, settled } = await recording(provider);
    // Its worker starts: it gets them all.
    expect(provider.getKeys().map((k) => `${k.participantIdentity}@${k.keyIndex}`)).toEqual(["bob@1", "carol@1"]);
    // A track published, the room reconnecting: nothing to hand over again.
    expect(provider.getKeys()).toEqual([]);
    expect(provider.getKeys()).toEqual([]);
    // A key set while it listens goes once, as it is set, and isn't asked for again.
    await provider.setKey("bob", 2, key(3));
    await settled();
    expect(set.map((s) => `${s.identity}@${s.index}`)).toEqual(["bob@2"]);
    expect(provider.getKeys()).toEqual([]);
  });

  it("hands every key to a manager that takes the provider on later, once", async () => {
    const provider = new FluxKeyProvider();
    await recording(provider);
    await provider.setKey("bob", 1, key(1));
    expect(provider.getKeys()).toHaveLength(1);
    expect(provider.getKeys()).toEqual([]);
    // Another room's manager (a new worker) starts listening: it needs what the first one had.
    await recording(provider);
    expect(provider.getKeys().map((k) => `${k.participantIdentity}@${k.keyIndex}`)).toEqual(["bob@1"]);
    expect(provider.getKeys()).toEqual([]);
  });

  it("keeps a key set while no worker listens for the next one that asks", async () => {
    const provider = new FluxKeyProvider();
    const listener = () => {};
    provider.on(KeyProviderEvent.SetKey, listener);
    expect(provider.getKeys()).toEqual([]);
    provider.off(KeyProviderEvent.SetKey, listener);
    // Nobody listening: the key waits.
    await provider.setKey("bob", 3, key(3));
    expect(provider.getKeys().map((k) => `${k.participantIdentity}@${k.keyIndex}`)).toEqual(["bob@3"]);
    expect(provider.getKeys()).toEqual([]);
  });

  it("refuses keys of the wrong size or index without touching anything", async () => {
    const provider = new FluxKeyProvider();
    await expect(provider.setKey("bob", 16, key(1))).rejects.toThrow(RangeError);
    await expect(provider.setKey("bob", 0, new Uint8Array(16))).rejects.toThrow(RangeError);
    expect(provider.holders()).toEqual([]);
  });
});
