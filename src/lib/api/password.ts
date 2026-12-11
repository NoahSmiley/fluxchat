// The Athion password, through the Flux server (crates/server, /api/auth/password/*; docs/E2EE.md,
// "The password"). The app derives its keys here (src/lib/password/derive.ts) and sends only the
// authKey, the salt and cost a new one is made with, and the DM vault sealed with the unlockKey,
// which Athion can't open. The one exception: an account from before Athion's new scheme moves
// over with the password itself, once (passwordUpgrade, passwordConfirmUpgrade).
import type { SessionUser } from "@/types/shared.js";
import type { Kdf } from "@/lib/password/derive.js";
import { get, post, setStoredToken } from "./base.js";
import type { KeyChange } from "./dmKeys.js";

/** The account's DM vault at Athion: V sealed with the password's unlockKey, or null, and its epoch. */
export interface DmVault {
  dmVault: string | null;
  /** Goes up when a reset by email clears the vault: a vault is made only at the current one. */
  epoch: number;
}

/**
 * The account's vault as Athion has it now: its epoch and whether it holds one (not the vault).
 * An epoch above the one this computer last had the password entered at means a reset by email
 * replaced the vault (src/lib/password/epoch.ts). `noPassword`: the account has no password at all
 * (it joined with a setup code and hasn't chosen one); absent otherwise.
 */
export const passwordVaultStatus = () => get<{ epoch: number; vault: boolean; noPassword?: boolean }>("/auth/password/vault-status");

/** The salt and Argon2 cost to derive with for `login` (an email or a username). */
export const passwordPrelogin = (login: string) => post<{ salt: string; kdf: unknown }>("/auth/password/prelogin", { login });

/**
 * Signs in with the password's authKey: the session, and the account's vault. 401 a wrong login
 * or password, 409 `{reason: "upgrade"}` an account from before Athion's new scheme, which moves
 * over with passwordUpgrade.
 */
export async function passwordLogin(body: { login: string; authKey: string }) {
  const result = await post<{ user: SessionUser; token: string; vault: DmVault }>("/auth/password/login", body);
  setStoredToken(result.token);
  return result;
}

/**
 * What an account from before sends to move over, once: the password as typed (Athion checks it
 * against the hash it kept from before, over TLS, and never keeps it), and the salt, cost, authKey
 * and athion.me's key's hash derived from that same password.
 */
export interface UpgradeCredentials {
  password: string;
  salt: string;
  kdf: Kdf;
  authKey: string;
  webKeyHash: string;
}

/**
 * Signs in an account from before (passwordLogin answered 409 `upgrade`) and moves it over on the
 * way, with the same password: the session and the vault, as passwordLogin answers. 401 a wrong
 * login or password.
 */
export async function passwordUpgrade(body: UpgradeCredentials & { login: string }) {
  const result = await post<{ user: SessionUser; token: string; vault: DmVault }>("/auth/password/upgrade", body);
  setStoredToken(result.token);
  return result;
}

/** passwordUpgrade for a computer already signed in to an account from before: its vault; 401 the wrong password. */
export const passwordConfirmUpgrade = (body: UpgradeCredentials) =>
  post<{ vault: DmVault }>("/auth/password/confirm-upgrade", body);

/**
 * Confirms it's the signed-in person with their password's authKey: the account's vault, and with
 * `binding`, a grant for exactly that key change (the key backup takes it in `x-flux-reauth`).
 */
export const passwordConfirm = (body: { authKey: string; binding?: KeyChange }) =>
  post<{ vault: DmVault; grant?: string }>("/auth/password/confirm", body);

/** Makes the account's vault where it has none, at `epoch`; 409 `exists` or `epoch` otherwise. */
export const passwordVault = (body: { authKey: string; dmVault: string; epoch: number }) =>
  post<{ epoch: number }>("/auth/password/vault", body);

/**
 * Replaces the account's vault (`current`, as this computer read it) with `dmVault`, for a key
 * change, which seals its new backup key with the new vault key; 409 `changed` when the vault
 * isn't `current` any more. The epoch stays.
 */
export const passwordVaultReplace = (body: { authKey: string; dmVault: string; current: string }) =>
  post<{ epoch: number }>("/auth/password/vault-replace", body);

/**
 * A new password: its salt and cost and Flux's authKey. Athion drops the vault and moves its epoch
 * on (the new epoch), clears athion.me's own sign-in key (set again there, through an email link:
 * nothing Flux relays sets it), and the server signs out every other session.
 */
export const passwordChange = (body: { oldAuthKey: string; salt: string; kdf: Kdf; authKey: string }) =>
  post<{ epoch: number }>("/auth/password/change", body);

/**
 * The first password of someone who joined with a setup code: `passwordToken` is the credential
 * (src/lib/setup-code.ts), which Athion checks against the commitment it kept. 410 a token Athion
 * no longer takes, 409 an account that has a password already.
 */
export const passwordFirst = (body: { passwordToken: string; salt: string; kdf: Kdf; authKey: string }) =>
  post<Record<string, never>>("/auth/password/first", body);
