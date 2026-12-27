/**
 * The voice servers this build can connect to: the `wss:` addresses of tauri.conf.json's
 * `connect-src` (src/lib/__tests__/csp.test.ts keeps them the same). Sent with every request for a
 * voice token, so the server never puts a call where this app can't follow. A new voice server
 * takes a release that names it here and there.
 */
export const VOICE_HOSTS: readonly string[] = ["wss://flux.athion.me", "wss://flux.trevorkerney.dev"];
