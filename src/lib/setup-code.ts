// Joining with a setup code (docs/ARCHITECTURE.md, "Authentication"). The owner adds a member on
// Athion and hands them 12 digits; typed on the sign-in page, they sign in with no browser and no
// password. The app makes a password token and sends the server only its SHA-256: with it, the
// member chooses their Athion password in Flux (src/stores/crypto.ts, choosePassword) before
// anything about their DM keys. The token stays on this computer, beside the session token, until
// Athion no longer takes it (the member has chosen a password).

import * as api from "@/lib/api/index.js";

const KEY = "flux-setup-code";

/** The code's digits as typed so far: anything else dropped, at most 12. */
export const codeDigits = (input: string) => input.replace(/\D/g, "").slice(0, 12);

/** Digits grouped as the code is read: "4829 1305 7612". */
export const groupCode = (digits: string) => digits.replace(/(\d{4})(?=\d)/g, "$1 ");

interface Kept {
  userId: string;
  passwordToken: string | null;
}

/** What this computer keeps. A 0.7 app's entry also held a setup pass, which is no use now: it is dropped. */
function read(): Kept | null {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Kept> & { pass?: unknown } | null;
    if (typeof kept?.userId !== "string") return null;
    const clean = { userId: kept.userId, passwordToken: typeof kept.passwordToken === "string" ? kept.passwordToken : null };
    if (kept.pass !== undefined) write(clean);
    return clean;
  } catch {
    return null;
  }
}

function write(kept: Kept | null) {
  if (kept?.passwordToken) localStorage.setItem(KEY, JSON.stringify(kept));
  else localStorage.removeItem(KEY);
}

/** What this computer keeps for `userId`, if anything: never another account's. */
function keptFor(userId: string | undefined): Kept | null {
  const kept = read();
  return kept && userId && kept.userId === userId ? kept : null;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** 32 random bytes in hex. */
const newSecret = () => hex(crypto.getRandomValues(new Uint8Array(32)));

export async function sha256Hex(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

/** Signs in with a code and keeps its password token for the account it signs in, if Athion took it. */
export async function signInWithCode(code: string): Promise<void> {
  const passwordToken = newSecret();
  const result = await api.redeemSetupCode({ code, passwordToken: await sha256Hex(passwordToken) });
  write(result.passwordToken ? { userId: result.user.id, passwordToken } : null);
}

/** Whether `userId` joined here with a code and may not have chosen a password yet. */
export const holdsPasswordToken = (userId: string | undefined) => !!keptFor(userId)?.passwordToken;

/** The SHA-256 of this computer's password token for `userId`: what Athion checks. Null without one. */
export async function passwordTokenHash(userId: string | undefined): Promise<string | null> {
  const token = keptFor(userId)?.passwordToken;
  return token ? sha256Hex(token) : null;
}

/** Forgets `userId`'s password token: they have chosen a password, or Athion no longer takes it. */
export function forgetPasswordToken(userId: string | undefined) {
  if (keptFor(userId)) write(null);
}

/**
 * Whether Athion still takes this computer's password token for `userId` (only the token's hash
 * is sent), forgetting one it doesn't: the member has chosen a password. False when unknown.
 */
export async function passwordTokenUsable(userId: string | undefined): Promise<boolean> {
  const hash = await passwordTokenHash(userId);
  if (!hash) return false;
  try {
    const { usable } = await api.setupCodePasswordUsable(hash);
    if (!usable) forgetPasswordToken(userId);
    return usable;
  } catch {
    return false;
  }
}
