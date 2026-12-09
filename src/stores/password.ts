// The Athion password's steps the stores share (docs/E2EE.md, "The password"): its keys from the
// salt and cost Athion keeps for the account, the account's vault key V from its vault, and what
// to tell the person when a step fails. Nothing here keeps a key: callers hold them for one flow.
import * as api from "@/lib/api/index.js";
import { acceptableKdf, derivePasswordKeys, ISSUED_KDF, WeakKdf, type Kdf, type PasswordKeys } from "@/lib/password/derive.js";
import { newVaultKey, openVault, sealVault, VaultMismatch } from "@/lib/password/vault.js";

export type { PasswordKeys };

/** What Flux says when the account still has a password from before passwords changed on Athion. */
export const UPGRADE_TEXT = "Your Athion account needs a one-time upgrade: sign in on athion.me once, then sign in here.";

const statusOf = (e: unknown) => (typeof e === "object" && e !== null ? (e as { status?: unknown }).status : undefined);
const reasonOf = (e: unknown) => (statusOf(e) !== undefined ? (e as { body?: { reason?: unknown } }).body?.reason : undefined);

/** A 409 from login or confirm for an account Athion hasn't upgraded yet. */
export const needsUpgrade = (e: unknown) => statusOf(e) === 409 && reasonOf(e) === "upgrade";

const KDF_PIN = "flux-kdf:";

/** A login as Athion and the server match it: the ends trimmed (as JavaScript trims), lowercased. */
const loginKey = (login: string) => KDF_PIN + login.trim().toLowerCase();

/**
 * The Argon2 cost this computer last derived `login`'s keys with and Athion took: a server can't
 * make it derive with a lower one (whose authKey would be cheaper to guess the password from).
 */
function pinnedKdf(login: string): Kdf | null {
  try {
    const pinned = JSON.parse(localStorage.getItem(loginKey(login)) ?? "null") as unknown;
    return acceptableKdf(pinned) ? pinned : null;
  } catch {
    return null;
  }
}

/**
 * Athion took keys derived with `kdf` for `login`: a lower cost is refused from now on. Pinned no
 * higher than the cost this app issues, so a server's made-up success can't pin a cost that locks
 * this computer out.
 */
export function pinKdf(login: string, kdf: Kdf): void {
  const capped = { alg: kdf.alg, m: Math.min(kdf.m, ISSUED_KDF.m), t: Math.min(kdf.t, ISSUED_KDF.t), p: Math.min(kdf.p, ISSUED_KDF.p) };
  const pinned = pinnedKdf(login);
  const higher = !pinned || capped.m >= pinned.m && capped.t >= pinned.t && capped.p >= pinned.p;
  try {
    if (higher) localStorage.setItem(loginKey(login), JSON.stringify(capped));
  } catch {
    // Not kept: the floor still holds.
  }
}

/** A password changed or reset (the vault's epoch moved on): the kept costs start over. */
export function forgetKdfPins(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(KDF_PIN)) localStorage.removeItem(key);
    }
  } catch {
    // Nothing kept.
  }
}

/** The password's keys for the account `login` names (an email or a username), with the cost they took. The password isn't sent. */
export async function passwordKeys(login: string, password: string): Promise<PasswordKeys & { kdf: Kdf }> {
  const { salt, kdf } = await api.passwordPrelogin(login.trim());
  const pinned = pinnedKdf(login);
  if (!acceptableKdf(kdf) || (pinned && (kdf.m < pinned.m || kdf.t < pinned.t || kdf.p < pinned.p))) throw new WeakKdf();
  return { ...(await derivePasswordKeys(password, salt, kdf)), kdf };
}

/**
 * V, the account's vault key: opened from its vault, or, where it has none, a new one its vault
 * is made with. When another computer made one meanwhile ("exists"), or a reset by email moved
 * the epoch on ("epoch"), the vault as it is now decides.
 */
export async function vaultKey(keys: PasswordKeys, vault: api.DmVault): Promise<string> {
  let now = vault;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (now.dmVault) return openVault(now.dmVault, keys.unlockKey);
    const made = newVaultKey();
    try {
      await api.passwordVault({ authKey: keys.authKey, dmVault: await sealVault(made, keys.unlockKey), epoch: now.epoch });
      return made;
    } catch (e) {
      if (statusOf(e) !== 409) throw e;
      now = (await api.passwordConfirm({ authKey: keys.authKey })).vault;
    }
  }
  throw new Error("Your messages' vault kept changing. Try again.");
}

/** What to say when a step with the password failed; `wrong` for a password Athion turned down. */
export function passwordErrorText(e: unknown, wrong = "That password isn't right."): string {
  const status = statusOf(e);
  if (status === 401) return wrong;
  if (needsUpgrade(e)) return UPGRADE_TEXT;
  if (status === 429) return "Too many tries. Wait a few minutes, then try again.";
  if (status === 502 || status === 503) return "Athion can't be reached right now. Try again in a little while.";
  if (e instanceof WeakKdf || e instanceof VaultMismatch) return e.message;
  if (e instanceof TypeError) return "Can't reach the server. Check your connection and try again.";
  return e instanceof Error && e.message ? e.message : "Something went wrong. Try again.";
}
