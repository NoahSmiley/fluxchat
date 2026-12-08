// Athion's page where the person signs in to Flux, or confirms it's them for a change of their
// encryption keys (docs/E2EE.md, "A fresh sign-in"). The app builds its address itself, from
// Athion's own address (VITE_ATHION_URL at build time, https://www.athion.me by default) and the
// code: never from the address the Flux server answers with, which a compromised server could point
// at a page of its own just as the app says Athion will ask for the password.

const ATHION = (import.meta.env.VITE_ATHION_URL || "https://www.athion.me").replace(/\/+$/, "");

/** An Athion code: 64 hex digits, as Athion makes them. */
const CODE = /^[0-9a-f]{64}$/;

/** Athion's sign-in page for `code`; throws for anything that isn't an Athion code. */
export function athionLoginUrl(code: string): string {
  if (!CODE.test(code)) throw new Error("The Flux server answered with a code that isn't Athion's. Try again.");
  return `${ATHION}/auth/ide-login?code=${code}&app=flux`;
}

/**
 * Athion's page where someone who joined with a setup code chooses their password, with the token
 * this computer keeps for that (src/lib/setup-code.ts). The token goes in the fragment, which the
 * browser never sends to a server. Throws for anything that isn't such a token.
 */
export function athionPasswordUrl(token: string): string {
  if (!CODE.test(token)) throw new Error("That isn't a password token.");
  return `${ATHION}/auth/password#t=${token}`;
}
