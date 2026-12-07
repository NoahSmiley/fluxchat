// Who wrote a backup version (docs/E2EE.md, "Trusting a version"). Every version carries the id
// of the computer that wrote it and that computer's ECDSA P-256 signature over the version: its
// account, number, writer, current key, sealed backup key, the backup key sealed for each
// computer, and the sealed ring. A computer takes a new backup key only from a version signed by
// one of the account's computers it already trusts and hasn't seen removed.
import { sign, toBase64, utf8, verify } from "./primitives.js";

const LABEL = "flux-dm-version-v1";

export interface VersionContent {
  userId: string;
  version: number;
  writer: string;
  publicKey: string;
  sealedKey: string;
  deviceKeys: Record<string, string>;
  data: string;
}

/** What is signed: the fields as a JSON array, the sealed backup keys sorted by computer. */
function signed(v: VersionContent): Uint8Array {
  const deviceKeys = Object.entries(v.deviceKeys).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return utf8(JSON.stringify([LABEL, v.userId, v.version, v.writer, v.publicKey, v.sealedKey, deviceKeys, v.data]));
}

/**
 * The key a version's backup key makes for writing the next version: HKDF-SHA-256 over the backup
 * key, salt "flux-dm-write-v1", info the user id. The server keeps only its SHA-256 (writeVerifier)
 * and lets a write in only if it shows the key (writeProof): only a holder of the backup key writes.
 */
async function writeKeyFor(backupKey: Uint8Array<ArrayBuffer>, userId: string): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey("raw", backupKey, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: utf8("flux-dm-write-v1"), info: utf8(userId) }, base, 256);
  return new Uint8Array(bits);
}

/** What a version carries about writing: the proof for the version it replaces, the verifier for itself. */
export async function writeFields(
  backupKey: Uint8Array<ArrayBuffer>,
  replacing: Uint8Array<ArrayBuffer> | null,
  userId: string,
): Promise<{ writeVerifier: string; writeProof?: string }> {
  const mine = await writeKeyFor(backupKey, userId);
  const writeVerifier = toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", mine)));
  return replacing ? { writeVerifier, writeProof: toBase64(await writeKeyFor(replacing, userId)) } : { writeVerifier };
}

export function signVersion(v: VersionContent, signingKey: CryptoKey): Promise<string> {
  return sign(signingKey, signed(v));
}

export function verifyVersion(v: VersionContent, signature: string, signingKey: JsonWebKey): Promise<boolean> {
  return verify(signingKey, signature, signed(v));
}
