// One-use codes (crates/server, routes/auth/codes.rs and routes/account_codes.rs): using one on the
// sign-in page, and making them as an admin.
import type { AccountCode, NewAccountCode, SessionUser } from "@/types/shared.js";
import type { Kdf } from "@/lib/password/derive.js";
import { del, get, post, setStoredToken } from "./base.js";
import type { DmVault } from "./password.js";

/** What a code is for: making an account, or a new password for the account named. */
export type CodePurpose = { kind: "invite" } | { kind: "reset"; username: string };

/** What goes to the server for a new password: its salt and cost, and the authKey they give. */
export interface NewCredentials {
  salt: string;
  kdf: Kdf;
  authKey: string;
}

/** What a code is for; it stays unused. 404 `invalid`, 410 `used` or `expired`, 429 `busy`. */
export const checkCode = (code: string) => post<CodePurpose>("/auth/code/check", { code });

async function signInWith(path: string, body: object) {
  const result = await post<{ user: SessionUser; token: string; vault: DmVault }>(path, body);
  setStoredToken(result.token);
  return result;
}

/** Makes an account with an invite and signs it in. 409 `username_taken` leaves the code unused. */
export const joinWithCode = (body: NewCredentials & { code: string; username: string }) => signInWith("/auth/code/join", body);

/** Sets the password a reset code is for, and signs in with it; every other session ends. */
export const resetWithCode = (body: NewCredentials & { code: string }) => signInWith("/auth/code/reset", body);

/** The server's codes, newest first (admins only); never the digits, which only making one shows. */
export const listAccountCodes = (serverId: string) => get<AccountCode[]>(`/servers/${serverId}/codes`);

/** A new invite, with who it is for as a note to the admins. */
export const createInvite = (serverId: string, note: string) =>
  post<NewAccountCode>(`/servers/${serverId}/codes`, note ? { note } : {});

/** A code someone sets a new password with, in place of any they had. */
export const createPasswordCode = (serverId: string, userId: string) =>
  post<NewAccountCode>(`/servers/${serverId}/members/${userId}/password-code`);

/** Cancels a code nobody has used. */
export const cancelAccountCode = (serverId: string, codeId: string) => del(`/servers/${serverId}/codes/${codeId}`);
