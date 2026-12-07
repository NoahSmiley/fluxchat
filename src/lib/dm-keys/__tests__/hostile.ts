// What a stolen computer of the account can do through its own session, by every rule the honest
// server holds it to (crates/server/src/routes/keys.rs put_backup): tests and the scenario
// simulator use it.
import type { DMKeysApi } from "../account.js";
import { fromBase64 } from "../primitives.js";
import { sealForDevice, sealRing, type Ring } from "../ring.js";
import { signVersion, writeFields } from "../versions.js";
import type { Computer } from "./computers.js";

/**
 * One ordinary version `thief` writes: the same account key and backup key as the latest, the
 * backup key sealed for every computer the latest version seals it for, signed by `thief`, showing
 * the write key. Only the sealed ring, which the server can't read, is the thief's: `ring`.
 * Resolves to whether the server took it.
 */
export async function ordinaryWrite(thief: Computer, ring: Ring): Promise<boolean> {
  const api: DMKeysApi = thief.api;
  const local = thief.account.local!;
  const userId = thief.account.userId;
  if (!local.backupKey) return false;
  const backupKey = fromBase64(local.backupKey);
  const latest = (await api.getKeyBackup().catch(() => null))?.backup;
  if (!latest) return false;
  const version = latest.version + 1;
  const deviceKeys: Record<string, string> = {};
  for (const d of thief.account.ring?.devices ?? []) {
    if (latest.deviceKeys[d.id]) deviceKeys[d.id] = await sealForDevice(backupKey, d, userId, version);
  }
  const content = { publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys, data: await sealRing(ring, backupKey, version) };
  const taken = await api.putKeyBackup({
    expectedVersion: latest.version, ...content, pastPublicKeys: [], writer: local.deviceId,
    signature: await signVersion({ userId, version, writer: local.deviceId, ...content }, local.signingKey.privateKey),
    ...(await writeFields(backupKey, backupKey, userId)),
  }).then(() => true, () => false);
  await thief.server.settle();
  return taken;
}
