// Password rules v1 (docs/E2EE.md, "The password"). The server never sees the password, so the app that takes one checks it: 12 or more characters, not on
// the bundled list of common passwords (common-passwords.txt: SecLists' 10k most common, and the
// 12-character-or-longer entries of the NCSC 100k list; MIT, see common-passwords.LICENSE), not
// a common one with numbers added, not a repeated character or a simple run, not the account's
// own name. No third-party service is asked.
import commonList from "./common-passwords.txt?raw";

export type PasswordProblem = "short" | "long" | "common" | "pattern" | "personal";

export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 256;

let common: Set<string> | null = null;
function commonPasswords(): Set<string> {
  return (common ??= new Set(commonList.split(/\r?\n/).filter(Boolean)));
}

const RUNS = ["0123456789".repeat(4), "abcdefghijklmnopqrstuvwxyz".repeat(2), "qwertyuiopasdfghjklzxcvbnm".repeat(2)];
// Digits, the space (U+0020 only) and ASCII punctuation, at either end: stripped before the list is checked.
const EDGES = /^[ 0-9!-/:-@[-`{-~]+|[ 0-9!-/:-@[-`{-~]+$/g;

function isRun(low: string): boolean {
  if ([...low].every((c) => c === low[0])) return true;
  return RUNS.some((run) => run.includes(low) || [...run].reverse().join("").includes(low));
}

/** What is wrong with `password` for the account named `username`, or null. */
export function passwordProblem(password: string, username?: string | null): PasswordProblem | null {
  const pw = password.normalize("NFKC");
  const length = [...pw].length;
  if (length < MIN_PASSWORD_LENGTH) return "short";
  if (length > MAX_PASSWORD_LENGTH) return "long";
  const low = pw.toLowerCase();
  const list = commonPasswords();
  if (list.has(low) || list.has(low.replace(EDGES, ""))) return "common";
  if (isRun(low)) return "pattern";
  const own = username?.normalize("NFKC").toLowerCase().trim() ?? "";
  if ([...own].length >= 4 && low.includes(own)) return "personal";
  return null;
}

export const PASSWORD_PROBLEM_TEXT: Record<PasswordProblem, string> = {
  short: `Use at least ${MIN_PASSWORD_LENGTH} characters. A few words you'll remember work well.`,
  long: `Use at most ${MAX_PASSWORD_LENGTH} characters.`,
  common: "That's one of the most common passwords. Choose one nobody else would.",
  pattern: "That's a pattern that's easy to guess. Choose something less regular.",
  personal: "Don't use your username in your password.",
};

/** What's wrong with a new password typed twice, before anything is worked out or sent; null if nothing. */
export function newPasswordError(password: string, repeat: string, username?: string | null): string | null {
  const problem = passwordProblem(password, username);
  if (problem) return PASSWORD_PROBLEM_TEXT[problem];
  return password === repeat ? null : "The two passwords don't match.";
}

/** What the person accepts with a password, said where one is chosen (docs/E2EE.md). */
export const PASSWORD_RISKS = [
  "Your password is the only way into your messages: a new computer opens them when you sign in with it.",
  "Choose one you use nowhere else. Someone who learns it, or guesses it from a copy of the server's database, can read them.",
  "Nobody can look it up. If you forget it, an admin can give you a code to choose a new one, and messages none of your computers still has are lost.",
  "Type it only in Flux: a fake sign-in page could copy it.",
];
