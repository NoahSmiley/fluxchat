// This device's call identity: an Ed25519 signing key (its 32-byte seed), made on first use
// and kept in IndexedDB. It signs this device's MLS key packages and commits and never leaves
// the device. Its fingerprint is what other people see in "Who can hear this call".
import { generateIdentity, identityFingerprint } from "./pkg/flux_e2ee.js";
import { IDENTITY_STORE, inTransaction } from "./db";
import { loadE2ee } from "./wasm";

const DEVICE_KEY = "device";
const SEED_BYTES = 32;

export interface DeviceIdentity {
  /** Secret. Pass to CallE2EE; never send it anywhere. */
  bytes: Uint8Array;
  /** First 16 bytes of SHA-256(public key), lowercase hex. */
  fingerprint: string;
}

let identity: Promise<DeviceIdentity> | null = null;

/** Loads this device's identity, creating and storing it the first time. */
export function loadOrCreateIdentity(): Promise<DeviceIdentity> {
  identity ??= create().catch((err: unknown) => {
    identity = null;
    throw err;
  });
  return identity;
}

async function create(): Promise<DeviceIdentity> {
  await loadE2ee();
  // Read and, if missing, write in one transaction, so two windows starting at once agree.
  const bytes = await inTransaction(IDENTITY_STORE, "readwrite", (store) => {
    let seed: Uint8Array | null = null;
    const req = store.get(DEVICE_KEY);
    req.onsuccess = () => {
      const stored: unknown = req.result;
      if (stored instanceof Uint8Array && stored.length === SEED_BYTES) {
        seed = stored;
      } else {
        seed = generateIdentity();
        store.put(seed, DEVICE_KEY);
      }
    };
    return () => {
      if (!seed) throw new Error("device identity was not read");
      return seed;
    };
  });
  return { bytes, fingerprint: identityFingerprint(bytes) };
}
