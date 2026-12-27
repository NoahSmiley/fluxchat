// The password at the Flux server (crates/server, /api/auth/password/*; docs/E2EE.md, "The
// password"). The app derives its keys here (src/lib/password/derive.ts) and sends only the
// authKey, the salt and cost a new one is made with, and the DM vault sealed with the unlockKey,
// which the server can't open.
import type { SessionUser } from "@/types/shared.js";
import type { Kdf } from "@/lib/password/derive.js";
import { get, post, setStoredToken } from "./base.js";
import type { KeyChange } from "./dmKeys.js";

/** The account's DM vault on the server: V sealed with the password's unlockKey, or null, and its epoch. */
export interface DmVault {
  dmVault: string | null;
  /** Goes up when a password changed or reset clears the vault: a vault is made only at the current one. */
  epoch: number;
}

/**
 * The account's vault as the server has it now: its epoch and whether it holds one (not the
 * vault). An epoch above the one this computer last had the password entered at means the password
 * changed or was reset (src/lib/password/epoch.ts).
 */
export const passwordVaultStatus = () => get<{ epoch: number; vault: boolean }>("/auth/password/vault-status");

/** The salt and Argon2 cost to derive with for `login` (a username, or `user.email`). */
export const passwordPrelogin = (login: string) => post<{ salt: string; kdf: unknown }>("/auth/password/prelogin", { login });

/**
 * Signs in with the password's authKey: the session, and the account's vault. 401 a wrong login
 * or password.
 */
export async function passwordLogin(body: { login: string; authKey: string }) {
  const result = await post<{ user: SessionUser; token: string; vault: DmVault }>("/auth/password/login", body);
  setStoredToken(result.token);
  return result;
}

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
 * A new password: its salt and cost, and the authKey. The server drops the vault, moves its epoch
 * on (the new epoch), and signs out every other session.
 */
export const passwordChange = (body: { oldAuthKey: string; salt: string; kdf: Kdf; authKey: string }) =>
  post<{ epoch: number }>("/auth/password/change", body);
