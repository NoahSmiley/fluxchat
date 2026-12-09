// Eighth review of the DM keys (2026-12-08, the password work at c4023e03). Each test states what
// the design promises (docs/E2EE.md) and FAILS while the problem is there; the failure message
// shows what went wrong. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import type { DMMessage } from "@/types/shared.js";
import type { KeyBackup } from "@/lib/api/dmKeys.js";
import { decryptV2, deriveDMKey } from "@/lib/crypto.js";
import { newVaultKey } from "@/lib/password/vault.js";
import { importPrivate, importPublic, keyId, parseWireKey } from "../primitives.js";
import { openRing, type Ring } from "../ring.js";
import { openBackupKey } from "../vault-key.js";
import { Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

const latestOf = (server: FakeServer, userId: string) => {
  const backups = server.user(userId).backups;
  return backups[backups.length - 1];
};

/** The ring a backup version holds, for whoever has a vault key that opens its sealed backup key. */
async function ringWith(backup: KeyBackup, vaultKey: string): Promise<Ring | null> {
  let backupKey: Uint8Array;
  try {
    backupKey = await openBackupKey(backup.sealedKey, vaultKey, "alice");
  } catch {
    return null;
  }
  return openRing(backup.data, backupKey, "alice", backup.version, await keyId(parseWireKey(backup.publicKey)!));
}

/** What `ring`'s keys read of Bob's `message` to Alice (null: nothing). */
async function readWithRing(server: FakeServer, ring: Ring, message: DMMessage): Promise<string | null> {
  const bob = await importPublic(parseWireKey(server.user("bob").current!)!);
  for (const k of ring.keys) {
    const key = await deriveDMKey(await importPrivate(k.privateKey), bob, DM);
    const opened = await decryptV2(message.ciphertext, key, { dmChannelId: DM, senderId: "bob" }).catch(() => null);
    if (opened !== null) return opened;
  }
  return null;
}

async function setting() {
  const server = new FakeServer();
  server.dm(DM, "alice", "bob");
  const mac = new Computer(server, "Mac");
  const pc = new Computer(server, "Bob's PC");
  const V1 = newVaultKey();
  await mac.signIn("alice");
  await mac.account.setUp(V1);
  await pc.signIn("bob");
  await pc.account.setUp(newVaultKey());
  await server.settle();
  await pc.send(DM, "alice", "before");
  return { server, mac, pc, V1 };
}

describe("review 8 PoCs", () => {
  it("R8-1. a vault from before a removal, served again, makes the Mac seal the account's newest keys with the old vault key", async () => {
    const { server, mac, pc, V1 } = await setting();
    // The laptop is unlocked with the password; whoever runs it (malware, a modified app) keeps V1.
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(V1)).toEqual({ ok: true });
    await server.settle();
    const keptV1 = V1;

    // Alice removes it. The change makes V2 (prepareKeyChange) and puts it in the vault first.
    await mac.signIn("alice");
    const V2 = await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    expect(await ringWith(latestOf(server, "alice"), keptV1)).toBeNull();

    // Later Alice signs in with her password on the Mac again (the server said her session ended,
    // or any other reason). The server answers the sign-in with the vault as it was before the
    // removal: V1 sealed with her unchanged password's unlockKey (it relayed that vault itself; or
    // it put it back at Athion with vault-replace and the fluxKey it saw, as the app's own
    // "put the old vault back" step does). It opens with her password, so finishKeys (ready) takes
    // V1 from vaultKey() and calls anchor(V1).
    await mac.account.anchor(keptV1);
    await server.settle();

    expect(await pc.account.acknowledge("alice", pc.account.notices.get("alice")!.contact.keyId)).toBe(true);
    const after = await pc.send(DM, "alice", "after the laptop was removed");
    expect(await mac.read(after, "bob")).toBe("after the laptop was removed");

    // The removed laptop's V1, with the server's copy of the backup, opens the newest version.
    const ring = await ringWith(latestOf(server, "alice"), keptV1);
    const theLaptopReads = ring && (await readWithRing(server, ring, after));
    // The design (account.ts removeDevice): "The removed computer, and anyone who had the old vault
    // key, keeps what it could read but opens nothing written after".
    expect({ theLaptopReads, sealedWithV2: !!(await ringWith(latestOf(server, "alice"), V2)) })
      .toEqual({ theLaptopReads: null, sealedWithV2: true });
  });

  it("R8-2. after a password change, whoever had the old password still reads what is sent to the account from then on", async () => {
    const { server, mac, pc, V1 } = await setting();
    // Eve had Alice's password: a script signs in (never a computer), opens the vault (V1) and the
    // backup, and keeps the ring: the account's private keys.
    const evesRing = (await ringWith(latestOf(server, "alice"), V1))!;
    expect(evesRing).not.toBeNull();

    // Alice changes her password in Flux: Athion drops the vault, the server ends every other
    // session (Eve's script's too), and the Mac makes a new vault key and moves the keys to it
    // (stores/crypto.ts changePassword -> finish -> vaultKey makes V2 -> anchor(V2)).
    // (Since the fix the Mac doesn't anchor there: changePassword rotates the account key, a key
    // change confirmed with the new password, sealed with a new vault key: prepareKeyChange, then
    // rotateKey with its approval. This is that step; the assertions are the review's.)
    await mac.account.prepareKeyChange();
    const V2 = await mac.account.rotateKey(server.approve("alice"));
    expect(V2).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await server.settle();
    expect(await ringWith(latestOf(server, "alice"), V1)).toBeNull();

    // Bob writes to Alice. Nothing told him her key changed: it didn't.
    // (Since the fix it did: Bob is told, and accepts the new key as after a removal, then writes.)
    expect(await pc.account.acknowledge("alice", pc.account.notices.get("alice")!.contact.keyId)).toBe(true);
    const after = await pc.send(DM, "alice", "after you changed your password");
    expect(await mac.read(after, "bob")).toBe("after you changed your password");

    // Eve has no session now, but the ring she kept and the message as the server stores it (a
    // copy of its database, a curious server) are enough.
    const eveReads = await readWithRing(server, evesRing, after);
    // stores/crypto.ts changePassword: "V goes with the old password: whoever had it opens nothing
    // written from now on".
    expect(eveReads).toBeNull();
  });
});
