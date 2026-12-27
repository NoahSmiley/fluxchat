// The 12-digit, one-use codes an admin makes (docs/ARCHITECTURE.md, "Authentication"): an invite
// makes an account, a password code sets a new password. Typed on the sign-in page.

/** The code's digits as typed so far: anything else dropped, at most 12. */
export const codeDigits = (input: string) => input.replace(/\D/g, "").slice(0, 12);

/** Digits grouped as the code is read: "4829 1305 7612". */
export const groupCode = (digits: string) => digits.replace(/(\d{4})(?=\d)/g, "$1 ");
