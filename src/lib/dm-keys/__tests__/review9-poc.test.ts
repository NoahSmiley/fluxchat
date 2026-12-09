// Ninth review of the DM keys (2026-12-08, the password work at edc3aac2). Each test states what
// the design promises (docs/E2EE.md) and FAILS while the problem is there; the failure message
// shows what went wrong. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import type { DMMessage } from "@/types/shared.js";
import type { KeyBackup } from "@/lib/api/dmKeys.js";
import { decryptV2, deriveDMKey } from "@/lib/crypto.js";
import { newVaultKey } from "@/lib/password/vault.js";
import type { DMKeysApi } from "../account.js";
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

async function ringWith(backup: KeyBackup, vaultKey: string): Promise<Ring | null> {
  let backupKey: Uint8Array;
  try {
    backupKey = await openBackupKey(backup.sealedKey, vaultKey, "alice");
  } catch {
    return null;
  }
  return openRing(backup.data, backupKey, "alice", backup.version, await keyId(parseWireKey(backup.publicKey)!));
}

async function readWithRing(server: FakeServer, ring: Ring, message: DMMessage): Promise<string | null> {
  const bob = await importPublic(parseWireKey(server.user("bob").current!)!);
  for (const k of ring.keys) {
    const key = await deriveDMKey(await importPrivate(k.privateKey), bob, DM);
    const opened = await decryptV2(message.ciphertext, key, { dmChannelId: DM, senderId: "bob" }).catch(() => null);
    if (opened !== null) return opened;
  }
  return null;
}

describe("review 9 PoCs", () => {
  it("R9-1. the server answers sealedWith() with an old version and anchor() with the latest: a computer that joined later seals with the removed laptop's vault key", async () => {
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
    // The laptop is unlocked with the password; whoever runs it keeps V1.
    const laptop = new Computer(server, "Laptop");
    await laptop.signIn("alice");
    expect(await laptop.account.unlock(V1)).toEqual({ ok: true });
    await server.settle();
    const oldVersion = latestOf(server, "alice");
    // The Mac removes it: a new account key and vault key V2.
    await mac.signIn("alice");
    const V2 = await mac.account.removeDevice(laptop.account.local!.deviceId, server.approve("alice"));
    await server.settle();
    const removedAt = latestOf(server, "alice").version;
    expect(await pc.account.acknowledge("alice", pc.account.notices.get("alice")!.contact.keyId)).toBe(true);
    // Later Alice adds her Desk, with the password (V2).
    const desk = new Computer(server, "Desk");
    await desk.signIn("alice");
    expect(await desk.account.unlock(V2)).toEqual({ ok: true });
    await server.settle();

    // The server, with the laptop's holder, turns on the Desk: the vault it hands over is the old
    // one (V1, sealed with Alice's unchanged password); the first latest version it answers is the
    // old one, sealed with V1; after that the real one; and it lists no version from before the
    // removal (it keeps eight anyway).
    const inside = desk.account as unknown as { api: DMKeysApi };
    const real = inside.api;
    let firstLatest = true;
    inside.api = {
      ...real,
      getKeyBackup: async (version?: number) => {
        if (version === undefined && firstLatest) {
          firstLatest = false;
          return { backup: oldVersion };
        }
        return real.getKeyBackup(version);
      },
      listKeyBackups: async () => {
        const { versions } = await real.listKeyBackups();
        return { versions: versions.filter((v) => v.version >= removedAt) };
      },
    };
    // stores/crypto.ts finishKeys, ready: "if (v && (await a.sealedWith(v))) { await a.anchor(v); ... }"
    const passes = await desk.account.sealedWith(V1);
    if (passes) await desk.account.anchor(V1);
    inside.api = real;
    await server.settle();

    const after = await pc.send(DM, "alice", "after the laptop was removed");
    const ring = await ringWith(latestOf(server, "alice"), V1);
    const theLaptopReads = ring && (await readWithRing(server, ring, after));
    // Round 9: "A computer with the keys only seals with a V that opens the latest version".
    expect({ checkPassed: passes, theLaptopReads }).toEqual({ checkPassed: false, theLaptopReads: null });
  });

});
