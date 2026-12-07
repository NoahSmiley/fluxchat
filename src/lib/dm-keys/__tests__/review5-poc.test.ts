// Fifth review of the DM keys (2026-12-07, 723d472). Each test states what the design promises
// (docs/E2EE.md) and FAILS while the problem is there; the failure message shows what leaked or
// what was lost. Nothing here changes the implementation.
import { describe, expect, it } from "vitest";
import type { DMKeysApi } from "../account.js";
import { fromBase64 } from "../primitives.js";
import { generateRecoveryKey } from "../recovery-key.js";
import { sealForDevice, sealRing, type Ring } from "../ring.js";
import { signVersion, writeFields } from "../versions.js";
import { Computer } from "./computers.js";
import { FakeServer } from "./fake-server.js";

const DM = "dm-ab";

/**
 * One ordinary version the stolen laptop writes through its own session, by every rule the honest
 * server holds it to (keys.rs put_backup): the same account key and backup key, the backup key
 * sealed for every computer the latest version seals it for, signed by the laptop, showing the
 * write key. Only the sealed ring, which the server can't read, is the thief's: `ring`.
 */
async function ordinaryWrite(laptop: Computer, ring: Ring): Promise<void> {
  const api: DMKeysApi = laptop.api;
  const local = laptop.account.local!;
  const backupKey = fromBase64(local.backupKey!);
  const latest = (await api.getKeyBackup()).backup!;
  const version = latest.version + 1;
  const deviceKeys: Record<string, string> = {};
  for (const d of laptop.account.ring!.devices) deviceKeys[d.id] = await sealForDevice(backupKey, d, "alice", version);
  const content = { publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version) };
  await api.putKeyBackup({
    expectedVersion: latest.version, ...content, pastPublicKeys: [], writer: local.deviceId,
    signature: await signVersion({ userId: "alice", version, writer: local.deviceId, ...content }, local.signingKey.privateKey),
    ...(await writeFields(backupKey, backupKey, "alice")),
  });
  await laptop.server.settle();
}

describe("review 5 PoCs", () => {
  it("R5-1. one ordinary write from a laptop about to be removed lists Alice's PC as removed: her Mac drops the PC for good, can no longer write, and removing the laptop locks the PC out", async () => {
    const server = new FakeServer();
    server.dm(DM, "alice", "bob");
    const mac = new Computer(server, "Mac");
    const pc = new Computer(server, "PC");
    const laptop = new Computer(server, "Stolen laptop");
    const recovery = generateRecoveryKey();
    await mac.signIn("alice");
    await mac.account.setUp(recovery);
    for (const c of [pc, laptop]) {
      await c.signIn("alice");
      await c.account.unlock(recovery);
    }
    await mac.signIn("alice");
    mac.account.dismissJoined();
    const pcId = pc.account.local!.deviceId;
    expect((await mac.account.devices()).map((d) => d.name).sort()).toEqual(["Mac", "PC", "Stolen laptop"]);

    // The laptop is stolen. The thief writes one ordinary version, which the honest server takes
    // (it is sealed for the PC as before; the server can't read the ring). Its ring says the PC was
    // removed. No removal happened: a removal comes only with an approved key change.
    const ring = laptop.account.ring!;
    await ordinaryWrite(laptop, { ...ring, devices: ring.devices.filter((d) => d.id !== pcId), removedDevices: [...ring.removedDevices, pcId] });
    await mac.signIn("alice");

    const macSees = {
      alert: mac.account.alert,
      computers: (await mac.account.devices()).map((d) => d.name).sort(),
      // An ordinary write of the Mac's (Settings > Privacy > Make a new one).
      newRecoveryKey: await mac.account.replaceRecoveryKey(generateRecoveryKey()).then(() => "made", (e: Error) => e.message),
    };
    // Alice removes the stolen laptop, as she should: a fresh approval, a new recovery key.
    const newRecovery = generateRecoveryKey();
    const removal = await mac.account.removeDevice(laptop.account.local!.deviceId, newRecovery, server.approve("alice"))
      .then(() => "removed", (e: Error) => e.message);
    await server.settle();
    await pc.signIn("alice");
    const pcAfterRemoval = pc.account.mode;
    // On the PC, she enters the new recovery key, as the locked PC asks.
    const pcUnlock = pcAfterRemoval === "locked"
      ? await pc.account.unlock(newRecovery).then((r) => (r.ok ? "ok" : r.reason), (e: Error) => e.message)
      : "not asked";

    expect({ ...macSees, removal, pcAfterRemoval, pcUnlock }).toEqual({
      alert: macSees.alert,
      computers: ["Mac", "PC", "Stolen laptop"],
      newRecoveryKey: "made",
      removal: "removed",
      pcAfterRemoval: "ready",
      pcUnlock: "not asked",
    });
  });
});
