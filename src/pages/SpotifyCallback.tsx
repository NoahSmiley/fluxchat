import { useEffect } from "react";
import { API_BASE } from "@/lib/serverUrl.js";
import { Spinner } from "@/components/ui/index.js";

/**
 * Spotify redirects here (http://127.0.0.1:1420/spotify-callback); hand the code and
 * state to the server's callback, which does the token exchange.
 */
export function SpotifyCallback() {
  useEffect(() => {
    window.location.href = `${API_BASE}/spotify/callback${window.location.search}`;
  }, []);

  return (
    <div className="layout-empty" aria-live="polite">
      <Spinner size={20} label="Linking Spotify" />
      <p className="layout-empty-text">Linking Spotify</p>
    </div>
  );
}
