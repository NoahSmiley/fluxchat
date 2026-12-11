import { describe, expect, it } from "vitest";
import { fromBase64Url, toBase64Url } from "@/lib/dm-keys/primitives.js";
import { acceptableKdf, argon2Master, derivePasswordKeys, deriveUpgradeKeys, ISSUED_KDF, keysFromMaster, newSalt, WeakKdf, type Kdf } from "../derive.js";
import { passwordProblem } from "../rules.js";
import { newVaultKey, openVault, sealVault, VaultMismatch } from "../vault.js";
import vectors from "./vectors.json";

describe("the password's keys", () => {
  it("are the shared vectors, as Athion's pages and iOS derive them", async () => {
    for (const v of vectors) {
      const kdf = v.kdf as Kdf;
      const master = await argon2Master(v.password, fromBase64Url(v.salt), kdf);
      expect(toBase64Url(master)).toBe(v.master);
      const keys = await keysFromMaster(master);
      // Flux's key is what Flux sends; athion.me's key, or anything made from it, Flux never makes.
      expect({ authKey: keys.authKey, unlockKey: toBase64Url(keys.unlockKey) }).toEqual({ authKey: v.fluxKey, unlockKey: v.unlockKey });
      expect(Object.keys(keys).sort()).toEqual(["authKey", "unlockKey"]);
      // At or above the floor, the checked way gives the same.
      if (acceptableKdf(kdf)) expect((await derivePasswordKeys(v.password, v.salt, kdf)).authKey).toBe(v.fluxKey);
    }
  });

  it("for an account from before moving over: the same keys, and athion.me's key's hash as Athion's pages make it, never the key", async () => {
    const v = vectors.find((x) => acceptableKdf(x.kdf) && x.kdf.m === 65536)!;
    const moved = await deriveUpgradeKeys(v.password, v.salt, v.kdf);
    expect({ authKey: moved.authKey, unlockKey: toBase64Url(moved.unlockKey), webKeyHash: moved.webKeyHash }).toEqual({
      authKey: v.fluxKey,
      unlockKey: v.unlockKey,
      webKeyHash: v.webKeyHash,
    });
    expect(Object.keys(moved).sort()).toEqual(["authKey", "unlockKey", "webKeyHash"]);
    await expect(deriveUpgradeKeys(v.password, v.salt, { ...ISSUED_KDF, m: 8192 })).rejects.toBeInstanceOf(WeakKdf);
  });

  it("refuses a cost below the floor or above the ceiling, and a salt that isn't 16 bytes", async () => {
    const salt = newSalt();
    for (const kdf of [
      { ...ISSUED_KDF, m: 8192 }, { ...ISSUED_KDF, t: 2 }, { ...ISSUED_KDF, p: 0 }, { ...ISSUED_KDF, m: 4194304 }, { ...ISSUED_KDF, t: 11 },
      { ...ISSUED_KDF, p: 5 }, { ...ISSUED_KDF, alg: "argon2i" }, { ...ISSUED_KDF, m: 65536.5 }, null, "argon2id",
    ]) {
      await expect(derivePasswordKeys("a long enough password", salt, kdf)).rejects.toBeInstanceOf(WeakKdf);
    }
    for (const bad of ["", "AAECAwQFBgcICQoLDA0O", "AAECAwQFBgcICQoLDA0ODw==", "AAECAwQFBgcICQoLDA0OD+"]) {
      await expect(derivePasswordKeys("a long enough password", bad, ISSUED_KDF)).rejects.toBeInstanceOf(WeakKdf);
    }
  });

  it("differ for another password, salt or cost; the authKey says nothing of the unlockKey", async () => {
    const salt = newSalt();
    const a = await derivePasswordKeys("correct horse battery staple", salt, ISSUED_KDF);
    const b = await derivePasswordKeys("correct horse battery stapler", salt, ISSUED_KDF);
    const c = await derivePasswordKeys("correct horse battery staple", newSalt(), ISSUED_KDF);
    expect(new Set([a.authKey, b.authKey, c.authKey]).size).toBe(3);
    expect(a.authKey).not.toBe(toBase64Url(a.unlockKey));
    expect(a.authKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("the vault", () => {
  it("opens with the unlockKey it was sealed with, and nothing else", async () => {
    const v = newVaultKey();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const sealed = await sealVault(v, key);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{64}$/);
    expect(await openVault(sealed, key)).toBe(v);
    await expect(openVault(sealed, crypto.getRandomValues(new Uint8Array(32)))).rejects.toBeInstanceOf(VaultMismatch);
    const flipped = sealed.slice(0, -2) + (sealed.endsWith("A") ? "BA" : "AA");
    await expect(openVault(flipped, key)).rejects.toBeInstanceOf(VaultMismatch);
    await expect(openVault("v2." + sealed.slice(3), key)).rejects.toBeInstanceOf(VaultMismatch);
    // Sealed again it differs (a fresh IV), and opens to the same key.
    const again = await sealVault(v, key);
    expect(again).not.toBe(sealed);
    expect(await openVault(again, key)).toBe(v);
  });
});

describe("password rules", () => {
  const account = { username: "noahsmile", email: "noah.smiley@example.com" };
  it("takes a long passphrase of its own", () => {
    expect(passwordProblem("lantern orchard quietly 7", account)).toBeNull();
    expect(passwordProblem("Grüße aus dem Garten 42", account)).toBeNull();
  });
  it("says what is wrong, in order", () => {
    expect(passwordProblem("short one", account)).toBe("short");
    expect(passwordProblem("x".repeat(257), account)).toBe("long");
    expect(passwordProblem("password1234", account)).toBe("common");
    expect(passwordProblem("Iloveyou!2024", account)).toBe("common");
    expect(passwordProblem("aaaaaaaaaaaaaaa", account)).toBe("common");
    expect(passwordProblem("ффффффффффффф", account)).toBe("pattern");
    expect(passwordProblem("hijklmnopqrstu", account)).toBe("pattern");
    expect(passwordProblem("qwertyuiopasdf", account)).toBe("pattern");
    expect(passwordProblem("9876543210987", account)).toBe("pattern");
    expect(passwordProblem("my noahsmile secret", account)).toBe("personal");
    expect(passwordProblem("Noah.Smiley rides bikes", account)).toBe("personal");
  });
  it("counts characters after NFKC, as Athion's pages do", () => {
    // Twelve characters as typed, eleven code points' worth of letters plus a ligature that NFKC splits.
    expect(passwordProblem("ﬁve lanterns", account)).toBeNull();
    expect([..."ﬁve lantern".normalize("NFKC")].length).toBe(12);
    expect(passwordProblem("ﬁve lantern", account)).toBeNull();
  });
});
