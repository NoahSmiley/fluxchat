const SERVER_URL = import.meta.env.VITE_SERVER_URL;

/** e.g. "https://flux.example.com/api", or "/api" for the same origin. */
export const API_BASE = SERVER_URL ? `${SERVER_URL.replace(/\/+$/, "")}/api` : "/api";

export function getGatewayUrl(): string {
  // Release builds have the server's address (.env.production); the dev build talks to the local
  // backend directly.
  if (!SERVER_URL) return `ws://127.0.0.1:${import.meta.env.VITE_API_PORT || "3001"}/gateway`;
  const url = new URL("/gateway", SERVER_URL);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
