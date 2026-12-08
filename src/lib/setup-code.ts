// Joining with a setup code (docs/ARCHITECTURE.md, "Authentication"). The owner adds a member on
// Athion and hands them 12 digits; typed on the sign-in page, they sign in with no browser and no
// password. The app makes two secrets and sends the server only their SHA-256:
// - the pass approves setting up the account's DM keys in place of Athion's page, for the session
//   the code started (docs/E2EE.md, "A fresh sign-in"). A session token alone can't use it.
// - the password token lets the member choose an Athion password on Athion's own page: when a
//   change that needs one comes (removing a computer, starting over), or from Settings.
// Both stay on this computer, beside the session token, until they are no use.

import * as api from "@/lib/api/index.js";
import type { KeyChange } from "@/lib/api/index.js";
import { athionPasswordUrl } from "@/lib/athion.js";

const KEY = "flux-setup-code";

/** The code's digits as typed so far: anything else dropped, at most 12. */
export const codeDigits = (input: string) => input.replace(/\D/g, "").slice(0, 12);

/** Digits grouped as the code is read: "4829 1305 7612". */
export const groupCode = (digits: string) => digits.replace(/(\d{4})(?=\d)/g, "$1 ");

interface Kept {
  userId: string;
  pass: string | null;
  passwordToken: string | null;
}

function read(): Kept | null {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return kept && typeof (kept as Kept).userId === "string" ? (kept as Kept) : null;
  } catch {
    return null;
  }
}

function write(kept: Kept | null) {
  if (kept && (kept.pass || kept.passwordToken)) localStorage.setItem(KEY, JSON.stringify(kept));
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

/** Signs in with a code and keeps its two secrets for the account it signs in. */
export async function signInWithCode(code: string): Promise<void> {
  const pass = newSecret();
  const passwordToken = newSecret();
  const result = await api.redeemSetupCode({ code, pass: await sha256Hex(pass), passwordToken: await sha256Hex(passwordToken) });
  write({ userId: result.user.id, pass, passwordToken: result.passwordToken ? passwordToken : null });
}

/** Whether this computer holds a setup code's approval for setting up `userId`'s keys. */
export const holdsSetupPass = (userId: string | undefined) => !!keptFor(userId)?.pass;

/** Whether `userId` joined here with a code and may not have chosen a password yet. */
export const holdsPasswordToken = (userId: string | undefined) => !!keptFor(userId)?.passwordToken;

function forget(userId: string | undefined, what: "pass" | "passwordToken") {
  const kept = keptFor(userId);
  if (kept) write({ ...kept, [what]: null });
}

/**
 * The grant the setup code gives for setting up, in place of Athion's approval; null when this
 * computer has no pass for `userId`, or the change isn't setting up. A pass the server no longer
 * takes (another sign-in, the account set up, 30 days gone) is forgotten, and like any failure
 * it throws, so the person is asked before Athion's page opens.
 */
export async function setupCodeGrant(change: KeyChange, userId: string | undefined): Promise<string | null> {
  const pass = keptFor(userId)?.pass;
  if (change.action !== "setup" || !pass) return null;
  try {
    const { grant } = await api.approveWithSetupCode({ ...change, pass });
    if (grant) return grant;
  } catch (e) {
    const status = (e as { status?: number } | null)?.status;
    if (status === 400 || status === 403 || status === 409) forget(userId, "pass");
  }
  throw new Error("Your code couldn't approve this. Continue in your browser to confirm it's you.");
}

/**
 * What goes after the address of Athion's confirm page so a member with no password can choose
 * one there (#first=<token>; a fragment never reaches a server); empty for everyone else.
 */
export function choosePasswordFragment(userId: string | undefined): string {
  const token = keptFor(userId)?.passwordToken;
  return token ? `#first=${token}` : "";
}

/** Athion's page for choosing a password with this computer's token, or null without one. */
export function choosePasswordUrl(userId: string | undefined): string | null {
  const token = keptFor(userId)?.passwordToken;
  return token ? athionPasswordUrl(token) : null;
}

/**
 * Whether Athion still takes this computer's password token for `userId` (only the token's hash
 * is sent), forgetting one it doesn't: the member has chosen a password. False when unknown.
 */
export async function passwordTokenUsable(userId: string | undefined): Promise<boolean> {
  const token = keptFor(userId)?.passwordToken;
  if (!token) return false;
  try {
    const { usable } = await api.setupCodePasswordUsable(await sha256Hex(token));
    if (!usable) forget(userId, "passwordToken");
    return usable;
  } catch {
    return false;
  }
}
