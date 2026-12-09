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

describe("verified frames", () => {
  it("shows a track only once it decrypts, from a member, under the current or the last epoch's key", () => {
    const v = frames();
    v.noteDecrypted("bob", "T1", 5);
    // No group yet: nothing.
    expect(v.isVerified("bob", "T1")).toBe(false);
    v.setGroup({ epoch: 5, members: ["me", "bob"] });
    expect(v.isVerified("bob", "T1")).toBe(true);
    // A track that never decrypted, or someone else's frames on it.
    expect(v.isVerified("bob", "T2")).toBe(false);
    expect(v.isVerified("carol", "T1")).toBe(false);
    // Two epochs on, that key is no longer current.
    v.setGroup({ epoch: 7, members: ["me", "bob"] });
    expect(v.isVerified("bob", "T1")).toBe(false);
    v.noteDecrypted("bob", "T1", 6);
    expect(v.isVerified("bob", "T1")).toBe(true);
    // The ring wraps at 16: epoch 16's key sits at 0, the one before at 15.
    v.setGroup({ epoch: 16, members: ["me", "bob"] });
    v.noteDecrypted("bob", "T1", 15);
    expect(v.isVerified("bob", "T1")).toBe(true);
    // Out of the group: nothing they send counts.
    v.setGroup({ epoch: 17, members: ["me"] });
    v.noteDecrypted("bob", "T1", 1);
    expect(v.isVerified("bob", "T1")).toBe(false);
    v.setGroup(null);
    expect(v.isMember("me")).toBe(false);
  });

  it("takes a member's native stream as theirs, never a viewer identity", () => {
    const v = frames();
    v.setGroup({ epoch: 0, members: ["bob"] });
    v.noteDecrypted("bob-stream", "S", 0);
    v.noteDecrypted("bob-viewer", "V", 0);
    expect(v.isVerified("bob-stream", "S")).toBe(true);
    expect(v.isMember("bob-viewer")).toBe(false);
    expect(v.isVerified("bob-viewer", "V")).toBe(false);
  });

  it("hears the worker, and only its decrypted reports", () => {
    const v = frames();
    v.setGroup({ epoch: 2, members: ["bob"] });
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

  it("overwrites every slot of someone who left, and a member's keys before the last epoch", async () => {
    const provider = new FluxKeyProvider();
    const { set, settled } = await recording(provider);
    await provider.setKey("bob", 1, key(1));
    await provider.setKey("bob", 2, key(2));
    await provider.setKey("bob", 3, key(3));
    await provider.setKey("carol", 3, key(4));
    await settled();
    const real = new Set(set.map((s) => s.key));
    set.length = 0;

    // Epoch 3 without carol: all 16 of hers go, and bob's key at 1 (epoch 2's and 3's stay).
    await provider.retain(3, ["me", "bob"]);
    await settled();
    expect(set.filter((s) => s.identity === "carol").map((s) => s.index)).toEqual([...Array(16).keys()]);
    expect(set.filter((s) => s.identity === "bob").map((s) => s.index)).toEqual([1]);
    // Random bytes, none of them a key anyone was given.
    expect(set.every((s) => !real.has(s.key))).toBe(true);
    expect(new Set(set.map((s) => s.key)).size).toBe(set.length);
    expect(provider.holders()).toEqual(["bob"]);
  });

  it("keeps the order keys were asked for, so a key given after an overwrite stands", async () => {
    const provider = new FluxKeyProvider();
    const { set, settled } = await recording(provider);
    await provider.setKey("carol", 5, key(5));
    // carol leaves and is back at once: the overwrite, then her new key, in that order.
    const leaving = provider.retain(6, ["me"]);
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
