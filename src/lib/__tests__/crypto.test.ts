import { describe, it, expect } from "vitest";
import {
  generateKeyPair,
  exportPublicKey,
  importPublicKey,
  deriveDMKey,
  encrypt,
  decrypt,
  decryptMessage,
  generateGroupKey,
  wrapGroupKey,
  unwrapGroupKey,
  exportKeyAsBase64,
} from "@/lib/crypto.js";

describe("crypto", () => {
  it("generateKeyPair returns a valid ECDH P-256 key pair", async () => {
    const pair = await generateKeyPair();
    expect(pair.publicKey).toBeDefined();
    expect(pair.privateKey).toBeDefined();
    expect(pair.publicKey.algorithm).toMatchObject({ name: "ECDH" });
    expect(pair.privateKey.algorithm).toMatchObject({ name: "ECDH" });
  });

  it("exportPublicKey + importPublicKey roundtrip", async () => {
    const pair = await generateKeyPair();
    const exported = await exportPublicKey(pair.publicKey);
    expect(typeof exported).toBe("string");
    expect(exported.length).toBeGreaterThan(0);

    const imported = await importPublicKey(exported);
    expect(imported.algorithm).toMatchObject({ name: "ECDH" });

    // Re-export and compare
    const reExported = await exportPublicKey(imported);
    expect(reExported).toBe(exported);
  });

  it("encrypt then decrypt returns original plaintext", async () => {
    const key = await generateGroupKey();
    const plaintext = "Hello, E2EE world!";
    const ciphertext = await encrypt(plaintext, key);

    expect(ciphertext).not.toBe(plaintext);

    const decrypted = await decrypt(ciphertext, key);
    expect(decrypted).toBe(plaintext);
  });

  it("deriveDMKey produces same key for both parties", async () => {
    const alice = await generateKeyPair();
    const bob = await generateKeyPair();
    const channelId = "test-dm-channel-123";

    const aliceKey = await deriveDMKey(alice.privateKey, bob.publicKey, channelId);
    const bobKey = await deriveDMKey(bob.privateKey, alice.publicKey, channelId);

    // Both keys should encrypt/decrypt interchangeably
    const message = "secret message";
    const encrypted = await encrypt(message, aliceKey);
    const decrypted = await decrypt(encrypted, bobKey);
    expect(decrypted).toBe(message);
  });

  it("wrapGroupKey + unwrapGroupKey roundtrip", async () => {
    const alice = await generateKeyPair();
    const bob = await generateKeyPair();
    const groupKey = await generateGroupKey();

    // Alice wraps for Bob
    const wrapped = await wrapGroupKey(groupKey, bob.publicKey, alice.privateKey);
    expect(typeof wrapped).toBe("string");

    // Bob unwraps using Alice's public key
    const unwrapped = await unwrapGroupKey(wrapped, alice.publicKey, bob.privateKey);

    // Verify the unwrapped key works the same
    const plaintext = "group message";
    const ciphertext = await encrypt(plaintext, groupKey);
    const decrypted = await decrypt(ciphertext, unwrapped);
    expect(decrypted).toBe(plaintext);
  });

  it("decryptMessage returns error placeholder with null key", async () => {
    const result = await decryptMessage("some-ciphertext", null);
    expect(result).toBe("[encrypted message - key unavailable]");
  });

  it("decryptMessage returns error placeholder with wrong key", async () => {
    const key1 = await generateGroupKey();
    const key2 = await generateGroupKey();
    const ciphertext = await encrypt("secret", key1);

    const result = await decryptMessage(ciphertext, key2);
    expect(result).toBe("[encrypted message - decryption failed]");
  });
});

// Produced by the implementation that shipped before this module was refactored. These must
// keep decrypting, or every stored DM and shared server key becomes unreadable.
describe("crypto wire format", () => {
  const ALICE_PRIVATE: JsonWebKey = { kty: "EC", crv: "P-256", x: "Do-LQasUMjrkwGain-Dd9RM-QkKJA1kESu9ApYmH4Tg", y: "_n1BC5Lg6rI12JVlsD7KgbO85f7iL3oVacd7WkbdLM8", d: "pDEfxdhdrXtrLrIMrSRFT3XoRaDFHKVX_j3G5FaH9qY" };
  const ALICE_PUBLIC: JsonWebKey = { kty: "EC", crv: "P-256", x: "Do-LQasUMjrkwGain-Dd9RM-QkKJA1kESu9ApYmH4Tg", y: "_n1BC5Lg6rI12JVlsD7KgbO85f7iL3oVacd7WkbdLM8" };
  const BOB_PRIVATE: JsonWebKey = { kty: "EC", crv: "P-256", x: "3NUr6Din-fSipqPgiq73numCNp6mEjeE4mYRysReAl8", y: "6bXtJuzqzzDLQwlA65jO2SiCNJ1CTzsjGl_3LZMp-Do", d: "6zKKsgES27jt6JvXcXQCP5Md8f9dQ0byRQIJS7N4s9I" };
  const BOB_PUBLIC: JsonWebKey = { kty: "EC", crv: "P-256", x: "3NUr6Din-fSipqPgiq73numCNp6mEjeE4mYRysReAl8", y: "6bXtJuzqzzDLQwlA65jO2SiCNJ1CTzsjGl_3LZMp-Do" };
  const DM_CHANNEL_ID = "dm-known-answer";
  const PLAINTEXT = "hello from the known-answer test";
  const DM_KEY = "XtfT0P95tBxDI2krttUwXPOeVfn2qi+bL0dBwdaXPbE=";
  const DM_CIPHERTEXT = "LZh153BonyFVaQHWNgFO2GT3ypu/mYkWbeOWLykt4RT197RKjHbSlrI4nxpgUoj+DLlURXX8ahLW3h2G";
  const GROUP_KEY = "K6UA8nAxobLBEzA+khEpyJb/VFqqoQJQQG4da5VdLG8=";
  const WRAPPED_GROUP_KEY = "Cs4eAiofXhBb14NfdgPi1UxGhw13wlNfsEEMsLuHSvl1jhNCgEgIGf0YNBGyp4ncMd6+nFLxZZfpalRP";

  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const importPrivate = (jwk: JsonWebKey) => crypto.subtle.importKey("jwk", jwk, ecdh, true, ["deriveKey", "deriveBits"]);
  const importPublic = (jwk: JsonWebKey) => crypto.subtle.importKey("jwk", jwk, ecdh, true, []);

  it("derives the same DM key and decrypts an existing DM", async () => {
    const key = await deriveDMKey(await importPrivate(BOB_PRIVATE), await importPublic(ALICE_PUBLIC), DM_CHANNEL_ID);
    expect(await exportKeyAsBase64(key)).toBe(DM_KEY);
    expect(await decrypt(DM_CIPHERTEXT, key)).toBe(PLAINTEXT);
  });

  it("unwraps an existing wrapped server key", async () => {
    const groupKey = await unwrapGroupKey(WRAPPED_GROUP_KEY, await importPublic(ALICE_PUBLIC), await importPrivate(BOB_PRIVATE));
    expect(await exportKeyAsBase64(groupKey)).toBe(GROUP_KEY);
  });

  it("wraps keys the recipient can unwrap", async () => {
    const groupKey = await generateGroupKey();
    const wrapped = await wrapGroupKey(groupKey, await importPublic(BOB_PUBLIC), await importPrivate(ALICE_PRIVATE));
    const unwrapped = await unwrapGroupKey(wrapped, await importPublic(ALICE_PUBLIC), await importPrivate(BOB_PRIVATE));
    expect(await exportKeyAsBase64(unwrapped)).toBe(await exportKeyAsBase64(groupKey));
  });
});
