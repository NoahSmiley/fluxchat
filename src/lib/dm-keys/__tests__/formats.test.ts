// Known answers for every stored and wire format of DM keys (docs/E2EE.md), computed
// independently in Python (`cryptography`) from the format as written down, not from this
// code. A change that breaks one makes existing backups, links or codes unusable.
import { describe, expect, it } from "vitest";
import { decryptV2, encryptV2, messageHeader } from "@/lib/crypto.js";
import { importAesKey } from "../primitives.js";
import { digitGroups, linkCode, linkConfirmCode, safetyCode } from "../codes.js";
import { linkCommitment } from "../link.js";
import { fromBase64, importPrivate, keyId, parseWireKey, toBase64, toWireKey } from "../primitives.js";
import { openBackupKey } from "../recovery-key.js";
import { openForDevice, openRing } from "../ring.js";
import { ALICE_PUBLIC, BOB_PRIVATE, KAT } from "./vectors.js";

const point = (jwk: JsonWebKey) => new Uint8Array([4, ...fromBase64Url(jwk.x!), ...fromBase64Url(jwk.y!)]);
function fromBase64Url(s: string): Uint8Array {
  return fromBase64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
}
const BACKUP_KEY = Uint8Array.from({ length: 32 }, (_, i) => i);

describe("DM key formats", () => {
  it("names a key by its point, however its JWK is written", async () => {
    expect(await keyId(ALICE_PUBLIC)).toBe(KAT.aliceKeyId);
    expect(await keyId(BOB_PRIVATE)).toBe(KAT.bobKeyId);
    // Extra members and another member order are the same key.
    expect(await keyId({ y: ALICE_PUBLIC.y, x: ALICE_PUBLIC.x, kty: "EC", crv: "P-256", ext: true, key_ops: [] })).toBe(KAT.aliceKeyId);
    const wire = btoa(JSON.stringify({ key_ops: [], ext: true, ...ALICE_PUBLIC }));
    expect(await keyId(parseWireKey(wire)!)).toBe(KAT.aliceKeyId);
    expect(parseWireKey(toWireKey(ALICE_PUBLIC))).toEqual(ALICE_PUBLIC);
    for (const junk of ["", "not base64!", btoa("[]"), btoa(JSON.stringify({ kty: "RSA" }))]) expect(parseWireKey(junk)).toBeNull();
  });

  it("uses the call code's formula for its codes", async () => {
    // crates/flux-e2ee/src/code.rs's known answer.
    expect(await digitGroups(Uint8Array.from({ length: 32 }, (_, i) => i), 6)).toBe("97037 54593 04436 82166 47746 11492");
  });

  it("opens a backup key sealed by a recovery key", async () => {
    expect([...(await openBackupKey(KAT.sealedKey, "0123456789".repeat(4), "user-alice"))]).toEqual([...BACKUP_KEY]);
  });

  it("opens a sealed ring, bound to its account, version and current key", async () => {
    const ring = await openRing(KAT.ringData, BACKUP_KEY, "user-alice", 3, KAT.aliceKeyId);
    expect(ring).toMatchObject({ v: 1, userId: "user-alice", current: KAT.aliceKeyId, keys: [] });
    await expect(openRing(KAT.ringData, BACKUP_KEY, "user-alice", 4, KAT.aliceKeyId)).rejects.toThrow();
    await expect(openRing(KAT.ringData, BACKUP_KEY, "user-bob", 3, KAT.aliceKeyId)).rejects.toThrow();
    await expect(openRing(KAT.ringData, BACKUP_KEY, "user-alice", 3, KAT.bobKeyId)).rejects.toThrow();
  });

  it("opens a backup key sealed for a computer's device key", async () => {
    const device = await importPrivate(BOB_PRIVATE);
    expect([...(await openForDevice(KAT.deviceSealed, device, "user-alice", "device-1", 5))]).toEqual([...BACKUP_KEY]);
    await expect(openForDevice(KAT.deviceSealed, device, "user-alice", "device-2", 5)).rejects.toThrow();
    await expect(openForDevice(KAT.deviceSealed, device, "user-alice", "device-1", 6)).rejects.toThrow();
  });

  it("gives both people the same safety code", async () => {
    const alice = { userId: "alice", key: point(ALICE_PUBLIC) };
    const bob = { userId: "bob", key: point(BOB_PRIVATE) };
    expect(await safetyCode(alice, bob)).toBe(KAT.safetyCode);
    expect(await safetyCode(bob, alice)).toBe(KAT.safetyCode);
    expect(KAT.safetyCode).toMatch(/^\d{5}( \d{5}){5}$/);
  });

  it("reads a v2 message only as sent by its sender, in its conversation, under its keys and id", async () => {
    // The two people's conversation key (src/lib/__tests__/crypto.test.ts).
    const key = await importAesKey(fromBase64("XtfT0P95tBxDI2krttUwXPOeVfn2qi+bL0dBwdaXPbE="), true);
    const header = { id: "0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b", from: KAT.aliceKeyId, to: KAT.bobKeyId, setUp: true };
    expect(messageHeader(KAT.messageV2)).toEqual(header);
    const context = { dmChannelId: "dm-known-answer", senderId: "user-alice" };
    expect(await decryptV2(KAT.messageV2, key, context)).toBe("sent under its own id");
    await expect(decryptV2(KAT.messageV2, key, { ...context, senderId: "user-bob" })).rejects.toThrow();
    await expect(decryptV2(KAT.messageV2, key, { ...context, dmChannelId: "dm-other" })).rejects.toThrow();
    const elsewhere = KAT.messageV2.replace(header.id, "11111111-2222-4333-8444-555555555555");
    await expect(decryptV2(elsewhere, key, context)).rejects.toThrow();
    const swapped = KAT.messageV2.replace(`${KAT.aliceKeyId}:${KAT.bobKeyId}`, `${KAT.bobKeyId}:${KAT.aliceKeyId}`);
    await expect(decryptV2(swapped, key, context)).rejects.toThrow();
    // Whether the sender set up is bound too: a server can't say they didn't.
    const notSetUp = KAT.messageV2.replace(`${KAT.bobKeyId}:1:`, `${KAT.bobKeyId}:0:`);
    expect(messageHeader(notSetUp)?.setUp).toBe(false);
    await expect(decryptV2(notSetUp, key, context)).rejects.toThrow();
    // What this code seals, it reads; a v1 message or anything else has no header.
    const sealed = await encryptV2("again", key, context, header);
    expect(messageHeader(sealed)).toEqual(header);
    expect(await decryptV2(sealed, key, context)).toBe("again");
    for (const other of [
      "LZh153BonyFVaQHWNgFO2GT3ypu", "v2:not-an-id:a:b:1:AAAA", `v2:${header.id}:${KAT.aliceKeyId}:${KAT.bobKeyId}:1`,
      `v2:${header.id}:${KAT.aliceKeyId}:${KAT.bobKeyId}:yes:AAAA`,
    ]) {
      expect(messageHeader(other)).toBeNull();
    }
  });

  it("makes the linking code and commitment from both keys and the request", async () => {
    expect(await linkCode(point(ALICE_PUBLIC), point(BOB_PRIVATE), "req-123")).toBe(KAT.linkCode);
    expect(await linkConfirmCode(point(ALICE_PUBLIC), point(BOB_PRIVATE), "req-123")).toBe(KAT.linkConfirmCode);
    expect(toBase64(await linkCommitment("req-123", point(ALICE_PUBLIC)))).toBe(KAT.linkCommitment);
  });
});
