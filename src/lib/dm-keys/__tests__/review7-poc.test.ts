// Seventh review of the DM keys (2026-12-08, the password work at 7fbc1227). Each test states what
// the design promises (docs/E2EE.md) and FAILS while the problem is there; the failure message
// shows what went wrong. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import type { DMMessage } from "@/types/shared.js";
import { decryptV2, deriveDMKey } from "@/lib/crypto.js";
import { newVaultKey } from "@/lib/password/vault.js";
import { importPrivate, importPublic, keyId, parseWireKey } from "../primitives.js";
import { openRing } from "../ring.js";
import { openBackupKey } from "../vault-key.js";
import type { KeyBackup } from "@/lib/api/dmKeys.js";
import { Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

/** What someone holding the vault key V reads of `message` with the backup `latest` alone. */
async function readWithVaultKey(server: FakeServer, latest: KeyBackup, vaultKey: string, message: DMMessage): Promise<string | null> {
  let backupKey: Uint8Array;
  try {
    backupKey = await openBackupKey(latest.sealedKey, vaultKey, "alice");
  } catch {
    return null;
  }
  const current = await keyId(parseWireKey(latest.publicKey)!);
  const ring = await openRing(latest.data, backupKey, "alice", latest.version, current);
  for (const k of ring.keys) {
    if ((await keyId(k.publicKey)) !== current) continue;
    const key = await deriveDMKey(await importPrivate(k.privateKey), await importPublic(parseWireKey(server.user("bob").current!)!), DM);
    return decryptV2(message.ciphertext, key, { dmChannelId: DM, senderId: "bob" }).catch(() => null);
  }
  return null;
}

describe("review 7 PoCs", () => {
  it("R7-1. a password once known opens what is sent after the password is changed and the computer it joined is removed", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "Bob's PC");
    // Alice sets up: V is the vault key her Athion vault holds, sealed with her password's unlockKey.
    const V = newVaultKey();
    await mac.signIn("alice");
    await mac.account.setUp(V);
    await pc.signIn("bob");
    await pc.account.setUp(newVaultKey());
    await server.settle();
    await pc.send(DM, "alice", "before");

    // Eve learns Alice's password (a reused one, a look over her shoulder). She signs in twice:
    // with the Flux app on her own laptop, which unlocks with the vault's V and joins the account,
    // and with a script that only asks for a session (POST /auth/password/login, which also
    // answers the vault, so she has V too) and never says it is a computer.
    const evesLaptop = new Computer(server, "Eve's laptop");
    await evesLaptop.signIn("alice");
    expect(await evesLaptop.account.unlock(V)).toEqual({ ok: true });
    await server.settle();
    const evesScript = server.apiFor("alice");
    const evesV = V;

    // Alice sees "A computer was added", changes her Athion password (Settings: the vault is
    // resealed with the new unlockKey, V itself is kept: src/stores/crypto.ts changePassword), and
    // removes Eve's laptop, confirmed with her new password. confirmChange passes the vault's V
    // (changeKeys -> vaultKey -> openVault), so that is what removeDevice seals the new backup key
    // with: the same V.
    const laptopId = evesLaptop.account.local!.deviceId;
    await mac.signIn("alice");
    await mac.account.removeDevice(laptopId, server.approve("alice"));
    await server.settle();
    expect(evesLaptop.account.mode).toBe("locked");

    // Bob accepts Alice's new key and writes to her.
    expect(await pc.account.acknowledge("alice", pc.account.notices.get("alice")!.contact.keyId)).toBe(true);
    const after = await pc.send(DM, "alice", "after you changed your password and removed that laptop");
    expect(await mac.read(after, "bob")).toBe("after you changed your password and removed that laptop");

    // Eve's script session was never a computer, so the removal didn't sign it out, and nothing
    // in Settings shows it. The new backup key is sealed with the V she kept.
    const { backup } = await evesScript.getKeyBackup();
    const throughHerSession = await readWithVaultKey(server, backup!, evesV, after);
    // A curious server, or a copy of its database, does the same with nothing from Alice's side.
    const users = server.user("alice").backups;
    const fromTheDatabase = await readWithVaultKey(server, users[users.length - 1], evesV, after);

    // The design: "The removed one keeps what it could read and opens nothing written after", and
    // a changed password is the way a person takes back an account whose password got out.
    expect({ throughHerSession, fromTheDatabase }).toEqual({ throughHerSession: null, fromTheDatabase: null });
  });
});
