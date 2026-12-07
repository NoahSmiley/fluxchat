import { describe, expect, it } from "vitest";
import {
  formatRecoveryKey, generateRecoveryKey, openBackupKey, parseRecoveryKey, RECOVERY_KEY_BITS, RECOVERY_KEY_DIGITS, recoveryKeyGroups,
  RecoveryKeyMismatch, sealBackupKey,
} from "../recovery-key.js";

describe("recovery key", () => {
  it("is 40 digits, at least 128 bits, shown as 8 groups of five", () => {
    expect(RECOVERY_KEY_DIGITS).toBe(40);
    expect(RECOVERY_KEY_BITS).toBeGreaterThanOrEqual(128);
    const digits = generateRecoveryKey();
    expect(digits).toMatch(/^\d{40}$/);
    expect(formatRecoveryKey(digits)).toMatch(/^\d{5}( \d{5}){7}$/);
    expect(recoveryKeyGroups(digits).join("")).toBe(digits);
  });

  it("draws every digit uniformly, from bytes below 250 only", () => {
    // Bytes 250-255 would favour 0-5; they must be drawn again, not used.
    const stream = [255, 250, 9, 251, 19];
    let at = 0;
    const scripted = (b: Uint8Array) => b.map(() => stream[at++ % stream.length]);
    expect(generateRecoveryKey(scripted)).toBe("9".repeat(40));

    // 25,000 keys, a million digits: each digit's share within 0.5% of a tenth.
    const counts = new Array(10).fill(0);
    for (let i = 0; i < 25_000; i++) for (const d of generateRecoveryKey()) counts[Number(d)]++;
    const total = counts.reduce((a, b) => a + b, 0);
    for (const c of counts) expect(Math.abs(c / total - 0.1)).toBeLessThan(0.005);
    // And keys don't repeat.
    const keys = new Set(Array.from({ length: 2000 }, () => generateRecoveryKey()));
    expect(keys.size).toBe(2000);
  });

  it("reads keys typed with spaces, dashes or line breaks", () => {
    const digits = "0123456789".repeat(4);
    for (const typed of [
      digits,
      formatRecoveryKey(digits),
      formatRecoveryKey(digits).replace(/ /g, "-"),
      formatRecoveryKey(digits).replace(/ /g, " – "),
      `  ${formatRecoveryKey(digits).replace(/ (?=\d{5} \d{5} \d{5} \d{5}$)/, "\n")}\n`,
    ]) {
      expect(parseRecoveryKey(typed)).toEqual({ ok: true, digits });
    }
    expect(parseRecoveryKey("")).toEqual({ ok: false, reason: "empty" });
    expect(parseRecoveryKey(" - ")).toEqual({ ok: false, reason: "empty" });
    expect(parseRecoveryKey(digits.slice(1))).toEqual({ ok: false, reason: "length" });
    expect(parseRecoveryKey(`${digits}0`)).toEqual({ ok: false, reason: "length" });
    expect(parseRecoveryKey(`${digits.slice(1)}O`)).toEqual({ ok: false, reason: "characters" });
  });

  it("opens the backup key it sealed, and refuses another key or account clearly", async () => {
    const backupKey = crypto.getRandomValues(new Uint8Array(32));
    const digits = generateRecoveryKey();
    const sealed = await sealBackupKey(backupKey, digits, "user-1");
    expect([...(await openBackupKey(sealed, digits, "user-1"))]).toEqual([...backupKey]);

    const typo = digits.slice(0, 39) + String((Number(digits[39]) + 1) % 10);
    await expect(openBackupKey(sealed, typo, "user-1")).rejects.toBeInstanceOf(RecoveryKeyMismatch);
    await expect(openBackupKey(sealed, digits, "user-2")).rejects.toThrow("That recovery key doesn't match");
    await expect(openBackupKey("bm90IHNlYWxlZA==", digits, "user-1")).rejects.toBeInstanceOf(RecoveryKeyMismatch);
  });
});
