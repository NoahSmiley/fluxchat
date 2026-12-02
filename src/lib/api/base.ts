import { API_BASE } from "@/lib/serverUrl.js";

const TOKEN_KEY = "flux-session-token";

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/** Headers carrying the session token, for requests that can't go through the JSON helpers. */
export function authHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  const token = getStoredToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

/** JSON request against the API; throws with the server's `error` message on failure. */
async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers = authHeaders();
  if (body !== undefined) headers.set("Content-Type", "application/json");

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    credentials: "include",
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const error: { error?: string } = await res.json().catch(() => ({}));
    throw new Error(error.error ?? `Request failed: ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

export function cursorQuery(cursor?: string) {
  return cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
}

export const get = <T>(path: string) => request<T>("GET", path);
export const post = <T = void>(path: string, body?: unknown) => request<T>("POST", path, body);
export const put = <T = void>(path: string, body?: unknown) => request<T>("PUT", path, body);
export const patch = <T = void>(path: string, body?: unknown) => request<T>("PATCH", path, body);
export const del = <T = void>(path: string, body?: unknown) => request<T>("DELETE", path, body);
