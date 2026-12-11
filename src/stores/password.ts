// The Athion password's steps the stores share (docs/E2EE.md, "The password"): its keys from the
// salt and cost Athion keeps for the account, the account's vault key V from its vault, and what
// to tell the person when a step fails. Nothing here keeps a key: callers hold them for one flow.
import * as api from "@/lib/api/index.js";
import { acceptableKdf, derivePasswordKeys, deriveUpgradeKeys, ISSUED_KDF, newSalt, WeakKdf, type Kdf, type PasswordKeys } from "@/lib/password/derive.js";
import { newVaultKey, openVault, sealVault, VaultMismatch } from "@/lib/password/vault.js";

export type { PasswordKeys };

/** When an account from before couldn't be moved over as it signed in. */
const MOVE_FAILED_TEXT = "Flux couldn't finish signing in this account just now. Try again in a little while.";

const statusOf = (e: unknown) => (typeof e === "object" && e !== null ? (e as { status?: unknown }).status : undefined);
const reasonOf = (e: unknown) => (statusOf(e) !== undefined ? (e as { body?: { reason?: unknown } }).body?.reason : undefined);

/**
 * A 409 from Athion for an account from before its new scheme (a bcrypt hash): it moves over with
 * the same password as it signs in (upgradeCredentials), with nothing for the person to do.
 */
export const needsUpgrade = (e: unknown) => statusOf(e) === 409 && reasonOf(e) === "upgrade";

/**
 * What moves an account from before over (docs/E2EE.md, "An account from before"), and the keys
 * it has from then on: the password as typed, which goes to Athion this once to be checked against
 * the hash it kept from before (as every sign-in sent it, before), and keys derived from that same
 * password with a new salt and the issued cost, athion.me's key's hash among them so the same
 * password signs in there too. The password is the one the person has: no rules are checked.
 */
async function upgradeCredentials(password: string): Promise<{ credentials: api.UpgradeCredentials; keys: PasswordKeys & { kdf: Kdf } }> {
  const salt = newSalt();
  const kdf = { ...ISSUED_KDF };
  const { webKeyHash, ...keys } = await deriveUpgradeKeys(password, salt, kdf);
  return { credentials: { password, salt, kdf, authKey: keys.authKey, webKeyHash }, keys: { ...keys, kdf } };
}

/** `call`, a request that moves an account over; a Flux server from before 0.8.5 has no route for it (404). */
async function movingOver<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (e) {
    throw statusOf(e) === 404 ? new Error(MOVE_FAILED_TEXT) : e;
  }
}

/**
 * Signs in an account from before (passwordLogin answered 409 `upgrade`) with the password typed,
 * moving it over on the way: the sign-in's answer, and the keys the account has from then on.
 */
export async function upgradeSignIn(login: string, password: string) {
  const moved = await upgradeCredentials(password);
  const result = await movingOver(api.passwordUpgrade({ login, ...moved.credentials }));
  return { result, keys: moved.keys };
}

/**
 * Runs `step` with the password's keys for the signed-in account. Where Athion answers that the
 * account is from before its new scheme (409 `upgrade`, at the first check, before anything
 * changed), the account moves over first with this same password (upgradeCredentials,
 * passwordConfirmUpgrade), keeping this session, and `step` runs once more with the keys it has
 * from then on. Nothing for the person to do either way.
 */
export async function withPasswordKeys<T>(who: Exclude<KdfFor, string>, password: string, step: (keys: PasswordKeys & { kdf: Kdf }) => Promise<T>): Promise<T> {
  const keys = await passwordKeys(who, password);
  try {
    return await step(keys);
  } catch (e) {
    if (!needsUpgrade(e)) throw e;
    const moved = await upgradeCredentials(password);
    await movingOver(api.passwordConfirmUpgrade(moved.credentials));
    return step(moved.keys);
  }
}

const KDF_PIN = "flux-kdf:";
const ACCOUNT_PIN = "flux-kdf-user:";

/**
 * Whose Argon2 cost a pin holds: a login as typed (an email or a username), or a signed-in account,
 * by its user id, with its email and username.
 */
export type KdfFor = string | { id: string; email?: string | null; username?: string | null };

/** A login as Athion and the server match it: the ends trimmed (as JavaScript trims), lowercased. */
const loginKey = (login: string) => KDF_PIN + login.trim().toLowerCase();

/** Where the pins that hold for `who` are kept: its account's (by user id), and each of its logins'. */
function pinKeys(who: KdfFor): string[] {
  if (typeof who === "string") return [loginKey(who)];
  const logins = [who.email, who.username].filter((l): l is string => typeof l === "string" && l.trim() !== "");
  return [ACCOUNT_PIN + who.id, ...logins.map(loginKey)];
}

function readPin(key: string): Kdf | null {
  try {
    const pinned = JSON.parse(localStorage.getItem(key) ?? "null") as unknown;
    return acceptableKdf(pinned) ? pinned : null;
  } catch {
    return null;
  }
}

/** Whether `kdf` is lower than `pin` in any of its costs. */
const below = (kdf: Kdf, pin: Kdf) => kdf.m < pin.m || kdf.t < pin.t || kdf.p < pin.p;

/**
 * Athion took keys derived with `kdf` for `who` (and the logins in `also`, as typed): a lower cost
 * is refused from now on, for its account and each of its logins. Each of the costs kept only ever
 * goes up, and nothing forgets them: not a newer vault epoch, which the server reports (a password
 * changed or reset is issued the same cost: docs/E2EE.md, "The password"). Kept no higher than the
 * cost this app issues, so a server's made-up success can't pin a cost that locks this computer out.
 */
export function pinKdf(who: KdfFor, kdf: Kdf, ...also: string[]): void {
  const capped = { alg: kdf.alg, m: Math.min(kdf.m, ISSUED_KDF.m), t: Math.min(kdf.t, ISSUED_KDF.t), p: Math.min(kdf.p, ISSUED_KDF.p) };
  for (const key of new Set([...pinKeys(who), ...also.filter((l) => l.trim() !== "").map(loginKey)])) {
    const pinned = readPin(key);
    const next = pinned ? { alg: capped.alg, m: Math.max(capped.m, pinned.m), t: Math.max(capped.t, pinned.t), p: Math.max(capped.p, pinned.p) } : capped;
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Not kept: the floor still holds.
    }
  }
}

/**
 * The password's keys for `who` (a login, or the signed-in account, whose email is the login), with
 * the cost they took. A cost below the floor, or below one pinned for the account or any of its
 * logins, is refused before anything is derived. The password isn't sent.
 */
export async function passwordKeys(who: KdfFor, password: string): Promise<PasswordKeys & { kdf: Kdf }> {
  const login = typeof who === "string" ? who : (who.email ?? "");
  const { salt, kdf } = await api.passwordPrelogin(login.trim());
  const pinned = pinKeys(who).map(readPin);
  if (!acceptableKdf(kdf) || pinned.some((pin) => !!pin && below(kdf, pin))) throw new WeakKdf();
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
  // An account from before that still isn't moved over once it was asked to (movingOver says why
  // when the server has no route for it).
  if (needsUpgrade(e)) return MOVE_FAILED_TEXT;
  if (status === 429) return "Too many tries. Wait a few minutes, then try again.";
  if (status === 502 || status === 503) return "Athion can't be reached right now. Try again in a little while.";
  if (e instanceof WeakKdf || e instanceof VaultMismatch) return e.message;
  if (e instanceof TypeError) return "Can't reach the server. Check your connection and try again.";
  return e instanceof Error && e.message ? e.message : "Something went wrong. Try again.";
}
