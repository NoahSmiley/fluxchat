// Athion's own address, for the one page the app sends people to: signing in on athion.me once, so
// an account from before passwords changed there can sign in to Flux. The app builds the address
// itself, from VITE_ATHION_URL at build time (https://www.athion.me by default): never from an
// address the Flux server answers with, which a compromised server could point at a look-alike
// page that copies the password.

const ATHION = (import.meta.env.VITE_ATHION_URL || "https://www.athion.me").replace(/\/+$/, "");

/** Athion's sign-in page. */
export function athionSignInUrl(): string {
  return `${ATHION}/login`;
}
