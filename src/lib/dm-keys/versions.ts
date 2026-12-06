// Who wrote a backup version (docs/E2EE.md, "Trusting a version"). Every version carries the id
// of the computer that wrote it and that computer's ECDSA P-256 signature over the version: its
// account, number, writer, current key, sealed backup key, the backup key sealed for each
// computer, and the sealed ring. A computer takes a new backup key only from a version signed by
// one of the account's computers it already trusts and hasn't seen removed.
import { sign, utf8, verify } from "./primitives.js";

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

export function signVersion(v: VersionContent, signingKey: CryptoKey): Promise<string> {
  return sign(signingKey, signed(v));
}

export function verifyVersion(v: VersionContent, signature: string, signingKey: JsonWebKey): Promise<boolean> {
  return verify(signingKey, signature, signed(v));
}
