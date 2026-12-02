import * as api from "@/lib/api/index.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { dbg } from "@/lib/debug.js";
import { initializeSDK } from "./player.js";
import type { SpotifyStore } from "./types.js";

const SCOPES = ["streaming", "user-read-email", "user-read-private", "user-modify-playback-state", "user-read-playback-state"];
const LINK_POLL_MS = 2000;
const LINK_TIMEOUT_MS = 300_000;
/** The desktop app catches the OAuth redirect on a local listener instead of the backend. */
const DESKTOP_REDIRECT_URI = "http://127.0.0.1:29170/callback";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function randomVerifier(length: number): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (v) => chars[v % chars.length]).join("");
}

async function codeChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function openExternal(url: string) {
  if (isTauri) {
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
      return;
    } catch (e) {
      dbg("spotify", "Opening the system browser failed", e);
    }
  }
  window.open(url, "_blank");
}

/**
 * Spotify OAuth with PKCE. The backend holds the verifier and exchanges the code; we open the
 * consent page and poll until the backend reports the account linked.
 */
export async function startOAuthFlow(store: SpotifyStore) {
  store.setState({ oauthError: null });
  const clientId = import.meta.env.VITE_SPOTIFY_CLIENT_ID as string | undefined;
  if (!clientId) {
    store.setState({ oauthError: "Spotify client ID not configured" });
    return;
  }

  try {
    const verifier = randomVerifier(64);
    const challenge = await codeChallenge(verifier);
    const { state, redirectUri: backendRedirectUri } = await api.initSpotifyAuth(verifier);

    let redirectUri = backendRedirectUri;
    if (isTauri) {
      const { invoke } = await import("@tauri-apps/api/core");
      const serverUrl = API_BASE.startsWith("/") ? "http://127.0.0.1:3001" : API_BASE.replace(/\/api$/, "");
      invoke("start_oauth_listener", { serverUrl }).catch((e) => dbg("spotify", "OAuth listener failed to start", e));
      redirectUri = DESKTOP_REDIRECT_URI;
    }

    const authUrl = new URL("https://accounts.spotify.com/authorize");
    authUrl.search = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      state,
      scope: SCOPES.join(" "),
      code_challenge_method: "S256",
      code_challenge: challenge,
    }).toString();
    await openExternal(authUrl.toString());

    store.setState({ polling: true });
    const poll = setInterval(async () => {
      try {
        const info = await api.getSpotifyAuthInfo();
        if (!info.linked) return;
        clearInterval(poll);
        store.setState({ account: info, polling: false });
        initializeSDK(store);
      } catch { /* not linked yet */ }
    }, LINK_POLL_MS);
    setTimeout(() => {
      clearInterval(poll);
      store.setState({ polling: false });
    }, LINK_TIMEOUT_MS);
  } catch (err) {
    dbg("spotify", "OAuth flow failed", err);
    store.setState({ oauthError: "Failed to start Spotify login. Check your connection." });
  }
}
