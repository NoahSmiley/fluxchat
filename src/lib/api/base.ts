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

/** A failed request: the server's `error` message, its status and the rest of its answer. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(typeof body.error === "string" ? body.error : `Request failed: ${status}`);
  }
}

/** JSON request against the API; throws an ApiError on failure. */
async function request<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
  const headers = authHeaders(extra);
  if (body !== undefined) headers.set("Content-Type", "application/json");

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    credentials: "include",
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const error: unknown = await res.json().catch(() => ({}));
    throw new ApiError(res.status, typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {});
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

export function cursorQuery(cursor?: string) {
  return cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
}

export const get = <T>(path: string) => request<T>("GET", path);
export const post = <T = void>(path: string, body?: unknown) => request<T>("POST", path, body);
export const put = <T = void>(path: string, body?: unknown, headers?: Record<string, string>) =>
  request<T>("PUT", path, body, headers);
export const patch = <T = void>(path: string, body?: unknown) => request<T>("PATCH", path, body);
export const del = <T = void>(path: string, body?: unknown) => request<T>("DELETE", path, body);
