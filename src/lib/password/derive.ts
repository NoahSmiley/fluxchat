// The Athion password, made into the keys the app uses (docs/E2EE.md, "The password"): Argon2id
// over the password and the account's salt, then HKDF into Flux's authKey (what Flux's server
// passes on to Athion, which keeps a slow hash of it) and an unlockKey (which opens the account's
// DM vault, and never leaves this computer). athion.me's own key (info athion-auth-web-v1) is the
// website's alone: Flux makes only its hash, once, for an account from before Athion's new scheme
// moving over with its password (deriveUpgradeKeys), and nothing else Flux relays sets it, so
// Flux's key signs in to nothing on athion.me. The server serves the salt and the Argon2 cost; this computer refuses a
// cost below the floor, which would make the authKey it sends cheap to guess the password from.
// Every label here is part of the format Athion's pages and iOS share.
import { argon2id } from "hash-wasm";
import { fromBase64Url, randomBytes, toBase64Url, utf8 } from "@/lib/dm-keys/primitives.js";

type Bytes = Uint8Array<ArrayBuffer>;

/** Argon2id's cost, as Athion's prelogin serves it: memory in KiB, passes, lanes. */
export interface Kdf {
  alg: "argon2id";
  m: number;
  t: number;
  p: number;
}

/** What a new password is derived with: 128 MiB, three passes, one lane. */
export const ISSUED_KDF: Kdf = { alg: "argon2id", m: 131072, t: 3, p: 1 };
/** The least this computer derives with, and the most (a denial of service otherwise). */
const KDF_FLOOR = { m: 65536, t: 3, p: 1 } as const;
const KDF_CEILING = { m: 1048576, t: 10, p: 4 } as const;
const SALT_BYTES = 16;

const FLUX_INFO = "athion-auth-flux-v1";
const UNLOCK_INFO = "athion-dm-unlock-v1";
const WEB_INFO = "athion-auth-web-v1";

/** The cost a server served isn't one this computer derives with. */
export class WeakKdf extends Error {
  constructor() {
    super("Athion asked for a password check this app doesn't do. Try again later.");
  }
}

export interface PasswordKeys {
  /** Flux's key, base64url, 43 characters: what Athion checks for Flux. */
  authKey: string;
  /** Opens the DM vault. Kept in memory only while it is used. */
  unlockKey: Bytes;
}

export function acceptableKdf(kdf: unknown): kdf is Kdf {
  const k = kdf as Partial<Kdf> | null;
  const int = (n: unknown, lo: number, hi: number) => typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi;
  return !!k && k.alg === "argon2id" && int(k.m, KDF_FLOOR.m, KDF_CEILING.m) && int(k.t, KDF_FLOOR.t, KDF_CEILING.t) && int(k.p, KDF_FLOOR.p, KDF_CEILING.p);
}

export function newSalt(): string {
  return toBase64Url(randomBytes(SALT_BYTES));
}

function saltBytes(salt: string): Bytes {
  const bytes = /^[A-Za-z0-9_-]{22}$/.test(salt) ? fromBase64Url(salt) : null;
  if (!bytes || bytes.length !== SALT_BYTES) throw new WeakKdf();
  return bytes;
}

async function hkdf(master: Bytes, info: string): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(info) }, key, 256));
}

/** Argon2id's output, any cost: for tests of the format only. derivePasswordKeys checks the cost. */
export async function argon2Master(password: string, salt: Bytes, kdf: Kdf): Promise<Bytes> {
  const out = await argon2id({
    password: utf8(password.normalize("NFKC")), salt, parallelism: kdf.p, iterations: kdf.t, memorySize: kdf.m, hashLength: 32, outputType: "binary",
  });
  return new Uint8Array(out);
}

export async function keysFromMaster(master: Bytes): Promise<PasswordKeys> {
  return { authKey: toBase64Url(await hkdf(master, FLUX_INFO)), unlockKey: await hkdf(master, UNLOCK_INFO) };
}

/** The password's keys, with the salt and cost Athion keeps for the account; a weak cost is refused. */
export async function derivePasswordKeys(password: string, salt: string, kdf: unknown): Promise<PasswordKeys> {
  if (!acceptableKdf(kdf)) throw new WeakKdf();
  return keysFromMaster(await argon2Master(password, saltBytes(salt), kdf));
}

/**
 * For an account from before Athion's new scheme moving over (src/stores/password.ts,
 * upgradeCredentials): the password's keys with a new salt and cost, as derivePasswordKeys makes
 * them, and from the same Argon2 run the hash of athion.me's key (webKeyHash, base64url SHA-256 of
 * it), so the same password signs in on athion.me afterwards. The key itself is dropped here.
 */
export async function deriveUpgradeKeys(password: string, salt: string, kdf: unknown): Promise<PasswordKeys & { webKeyHash: string }> {
  if (!acceptableKdf(kdf)) throw new WeakKdf();
  const master = await argon2Master(password, saltBytes(salt), kdf);
  const webKey = await hkdf(master, WEB_INFO);
  const webKeyHash = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", webKey)));
  webKey.fill(0);
  return { ...(await keysFromMaster(master)), webKeyHash };
}
