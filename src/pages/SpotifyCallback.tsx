import { useEffect } from "react";
import { API_BASE } from "@/lib/serverUrl.js";

/**
 * Spotify redirects here (http://127.0.0.1:1420/spotify-callback); hand the code and
 * state to the server's callback, which does the token exchange.
 */
export function SpotifyCallback() {
  useEffect(() => {
    window.location.href = `${API_BASE}/spotify/callback${window.location.search}`;
  }, []);

  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100vh", background: "#1a1a2e", color: "#fff", fontFamily: "system-ui" }}>
      <p>Linking Spotify...</p>
    </div>
  );
}
