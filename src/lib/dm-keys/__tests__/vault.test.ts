// The account's vault key from the password (docs/E2EE.md, "The password"): an account on a 0.7
// recovery key moves to it on a computer that holds its keys; one whose vault a reset by email
// dropped gets a new account key and vault key there; a new computer opens the backup with the
// vault key alone.
import { describe, expect, it } from "vitest";
import { newVaultKey } from "@/lib/password/vault.js";
import { ApprovalNeeded, DECRYPTION_FAILED, type DMKeysApi } from "../account.js";
import { aad, fromBase64, hkdfAesKey, open, randomBytes, seal, utf8 } from "../primitives.js";
import { sealForDevice, sealRing } from "../ring.js";
import { sealBackupKey } from "../vault-key.js";
import { writeFields } from "../versions.js";
import { Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

/** 0.7's recovery-key seal of a backup key (src/lib/dm-keys/recovery-key.ts as released). */
const LEGACY = "flux-dm-recovery-v1";
const legacyKey = (digits: string, userId: string) => hkdfAesKey(utf8(digits), LEGACY, utf8(userId));
const legacySeal = async (backupKey: Uint8Array, digits: string, userId: string) => seal(await legacyKey(digits, userId), backupKey, aad(LEGACY, userId));
const legacyOpens = async (sealedKey: string, digits: string, userId: string) =>
  open(await legacyKey(digits, userId), sealedKey, aad(LEGACY, userId)).then(() => true, () => false);

type Write = (build: (base: { ring: unknown }) => Promise<{ ring: unknown; backupKey: Uint8Array; sealedKey: string }>) => Promise<void>;

/** The account as 0.7 left it: its newest version's backup key sealed with a recovery key. */
async function onRecoveryKey(c: Computer, digits: string): Promise<void> {
  const inside = c.account as unknown as { serial<T>(run: () => Promise<T>): Promise<T>; write: Write };
  const backupKey = randomBytes(32);
  const sealedKey = await legacySeal(backupKey, digits, c.account.userId);
  await inside.serial(() => inside.write(async (base) => ({ ring: base.ring, backupKey, sealedKey })));
}

function setting() {
  const server = new FakeServer();
  server.dm(DM, "alice", "bob");
  return server;
}

describe("the vault key", () => {
  it("moves an account on a 0.7 recovery key to the vault on a computer that holds its keys", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    const digits = "0123456789".repeat(4);
    await onRecoveryKey(mac, digits);
    await pc.signIn("bob");
    const before = await pc.send(DM, "alice", "while on the recovery key");
    await mac.signIn("alice");
    expect(mac.account.onRecoveryKey).toBe(true);

    // She enters her password on the Mac: its vault key now seals the backup, under a new backup key.
    const vault = newVaultKey();
    expect(await mac.account.anchor(vault)).toBe(true);
    await server.settle();
    expect(mac.account.onRecoveryKey).toBe(false);
    const latest = server.user("alice").backups[server.user("alice").backups.length - 1];
    expect(await legacyOpens(latest.sealedKey, digits, "alice")).toBe(false);
    // Again with the same vault key, nothing more is written.
    await mac.idle();
    const versions = server.user("alice").backups.length;
    expect(await mac.account.anchor(vault)).toBe(false);
    expect(server.user("alice").backups.length).toBe(versions);

    // A new computer opens it with the password alone, and reads what came before.
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(vault)).toEqual({ ok: true });
    await server.settle();
    expect(await laptop.read(before, "bob")).toBe("while on the recovery key");
    expect(laptop.account.onRecoveryKey).toBe(false);
  });

  it("after a reset by email, a computer that holds the keys makes a new account key and vault key: nothing is lost", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    const first = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(first);
    await pc.signIn("bob");
    const early = await pc.send(DM, "alice", "before the reset");

    // The reset drops the vault at Athion; she enters her new password on the Mac, which doesn't
    // seal with a vault key that doesn't open the latest version: it rotates (stores/crypto.ts
    // finishKeys), and puts the new vault key in the vault. (Counted once the Mac's write for Bob's
    // key, which it just learned, is done.)
    await mac.idle();
    const versions = server.user("alice").backups.length;
    expect(await mac.account.anchor(newVaultKey())).toBe(false);
    expect(server.user("alice").backups.length).toBe(versions);
    await mac.account.prepareKeyChange();
    const second = await mac.account.rotateKey(server.approve("alice"));
    await server.settle();
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(first)).toMatchObject({ ok: false });
    expect(await laptop.account.unlock(second)).toEqual({ ok: true });
    await server.settle();
    expect(await laptop.read(early, "bob")).toBe("before the reset");
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Laptop", "Mac"]);
  });

  it("a start over elsewhere after a reset, then the new password where the keys are: they go into the new start, whatever alert hid it", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await pc.signIn("bob");
    const early = await pc.send(DM, "alice", "before the reset");
    // The reset; a new computer can open nothing, and she starts over there before the Mac had the
    // new password.
    const second = newVaultKey();
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(second)).toEqual({ ok: false, reason: "mismatch" });
    // Starting over puts a new vault key in the vault: what the password opens from now on.
    const third = await laptop.account.startOver(server.approve("alice"));
    await server.settle();
    // The Mac, signed in again, has a tampering alert from before (which keeps a version it can't
    // check from showing as one): the new password takes the start over in, with the Mac's keys.
    await mac.signIn("alice");
    mac.account.alert = "tampered";
    expect(await mac.account.anchor(third)).toBe(true);
    await server.settle();
    expect(await mac.account.anchor(third)).toBe(false);
    // So a computer that comes in now (or the Mac reinstalled) reads what came before.
    const desk = new Computer(server, "Desk");
    await desk.signIn("alice");
    expect(await desk.account.unlock(third)).toEqual({ ok: true });
    await server.settle();
    expect(await desk.read(early, "bob")).toBe("before the reset");
  });

  it("an old vault served again is never sealed with: not by a computer that saw it replaced, nor by one the server still lists it to", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const V1 = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(V1);
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(V1)).toEqual({ ok: true });
    await server.settle();
    await mac.signIn("alice");
    const V2 = await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    // A computer that joins after the removal never had V1's versions as its own.
    const desk = new Computer(server, "Desk");
    await desk.signIn("alice");
    expect(await desk.account.unlock(V2)).toEqual({ ok: true });
    await server.settle();
    await mac.idle();
    await desk.idle();
    const versions = server.user("alice").backups.length;
    expect(await mac.account.anchor(V1)).toBe(false);
    expect(await desk.account.anchor(V1)).toBe(false);
    expect(server.user("alice").backups.length).toBe(versions);
    expect(await mac.account.sealedWith(V2)).toBe(true);
  });

  it("a rotation gives the account a new key and vault key, every computer kept: what the old ones open stops there", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const laptop = new Computer(server, "Laptop");
    const pc = new Computer(server, "Bob's PC");
    const V1 = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(V1);
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(V1)).toEqual({ ok: true });
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await server.settle();
    const before = await pc.send(DM, "alice", "before the password changed");
    const keyBefore = server.user("alice").current;

    // Without an approval for exactly that, nothing changes.
    await mac.account.prepareKeyChange();
    await expect(mac.account.rotateKey()).rejects.toBeInstanceOf(ApprovalNeeded);
    const V2 = await mac.account.rotateKey(server.approve("alice"));
    await server.settle();
    expect(server.user("alice").current).not.toBe(keyBefore);
    expect(await mac.account.sealedWith(V2)).toBe(true);
    expect(await mac.account.sealedWith(V1)).toBe(false);
    // The laptop is still in, with the new key; both still read what came before.
    await laptop.signIn("alice");
    await server.settle();
    expect(laptop.account.ring?.current).toBe(mac.account.ring?.current);
    expect(await laptop.read(before, "bob")).toBe("before the password changed");
    expect(await mac.read(before, "bob")).toBe("before the password changed");
    // Bob is told, accepts, and what he sends then is sealed to the new key.
    expect(pc.account.notices.get("alice")?.kind).toBe("changed");
  });

  it("with no computer holding the keys, a new computer can only start over: what came before is lost there", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await pc.signIn("bob");
    const early = await pc.send(DM, "alice", "before the reset");

    // The Mac is gone; the reset gave her a new vault, which opens nothing the account wrote.
    const second = newVaultKey();
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.anchor(second)).toBe(false);
    expect(await laptop.account.unlock(second)).toEqual({ ok: false, reason: "mismatch" });
    // Starting over puts a new vault key in the vault (the start over's own).
    const third = await laptop.account.startOver(server.approve("alice"));
    await server.settle();
    expect(laptop.account.mode).toBe("ready");
    expect(await laptop.read(early, "bob")).toBe(DECRYPTION_FAILED);
    // A computer that comes in after reads from the new start, with the new vault.
    const desk = new Computer(server, "Desk");
    await desk.signIn("alice");
    expect(await desk.account.unlock(third)).toEqual({ ok: true });
  });

  it("moves off a recovery key only while the version its write builds on is still on one: a vault-sealed version there seals nothing (review 9, R9-1)", async () => {
    const server = setting();
    const mac = new Computer(server, "Mac");
    await mac.signIn("alice");
    await mac.account.setUp(newVaultKey());
    await onRecoveryKey(mac, "0123456789".repeat(4));
    await server.settle();
    const backups = server.user("alice").backups;
    const onRecovery = backups[backups.length - 1];
    // While the Mac is away, a holder of the backup key writes a version sealed with a vault key
    // of its own (V1), on the same backup key, so the Mac can walk to it.
    mac.goOffline();
    const backupKey = fromBase64(mac.account.local!.backupKey!);
    const version = onRecovery.version + 1;
    const ring = mac.account.ring!;
    const deviceKeys: Record<string, string> = {};
    for (const d of ring.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
    server.inject("alice", {
      publicKey: onRecovery.publicKey, sealedKey: await sealBackupKey(backupKey, newVaultKey(), "alice"), deviceKeys,
      data: await sealRing(ring, backupKey, version), writer: null, signature: null,
    }, (await writeFields(backupKey, null, "alice")).writeVerifier);
    // The server answers anchor's look with the version on the recovery key, and the write's with
    // the latest: the move is decided again on what the write builds on.
    const inside = mac.account as unknown as { api: DMKeysApi };
    const real = inside.api;
    let first = true;
    inside.api = {
      ...real,
      getKeyBackup: async (v?: number) => {
        if (v === undefined && first) {
          first = false;
          return { backup: onRecovery };
        }
        return real.getKeyBackup(v);
      },
    };
    await mac.idle();
    const before = server.user("alice").backups.length;
    expect(await mac.account.anchor(newVaultKey())).toBe(false);
    inside.api = real;
    expect(server.user("alice").backups.length).toBe(before);
  });
});
