/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Server origin, e.g. "https://flux.example.com". Unset means same origin (the Vite proxy in dev). */
  readonly VITE_SERVER_URL?: string;
  /** Backend port the Tauri dev build connects its WebSocket to directly. */
  readonly VITE_API_PORT?: string;
  readonly VITE_SPOTIFY_CLIENT_ID?: string;
}

declare const __APP_VERSION__: string;
