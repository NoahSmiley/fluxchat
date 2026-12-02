import { isTauri } from "./tauri.js";

const SERVER_URL = import.meta.env.VITE_SERVER_URL;

/** e.g. "https://flux.example.com/api", or "/api" for the same origin. */
export const API_BASE = SERVER_URL ? `${SERVER_URL.replace(/\/+$/, "")}/api` : "/api";

export function getGatewayUrl(): string {
  if (SERVER_URL) {
    const url = new URL("/gateway", SERVER_URL);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  }
  // The Tauri dev build talks to the backend directly; the browser (and e2e tests) use the Vite proxy.
  if (import.meta.env.DEV && isTauri) {
    return `ws://127.0.0.1:${import.meta.env.VITE_API_PORT || "3001"}/gateway`;
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/gateway`;
}
