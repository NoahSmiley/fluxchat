import type { ProfileUpdate, SessionUser, UserProfile } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { authHeaders, patch, post, setStoredToken } from "./base.js";

interface SsoInitiateResponse {
  code: string;
  expiresAt: string;
  loginUrl: string;
}

interface SsoPollResponse {
  status?: string;
  user?: SessionUser;
  token?: string;
}

export const ssoInitiate = () => post<SsoInitiateResponse>("/auth/sso/initiate");

export async function ssoPoll(code: string) {
  const result = await post<SsoPollResponse>("/auth/sso/poll", { code });
  if (result.token) setStoredToken(result.token);
  return result;
}

/**
 * Development only: signs in through the server's test-signup route, which exists only when the
 * server runs with a `test-` or `e2e-` auth secret. The UI that calls this is compiled out of
 * release builds.
 */
export async function localSignIn(username: string) {
  const result = await post<{ user: SessionUser; token: string }>("/auth/test-signup", {
    email: `${username.toLowerCase()}@flux.local`,
    username,
  });
  setStoredToken(result.token);
  return result.user;
}

export async function signOut() {
  try {
    await post("/auth/sign-out");
  } finally {
    setStoredToken(null);
  }
}

/** The current user, or null when signed out. */
export async function getSession(): Promise<SessionUser | null> {
  const res = await fetch(`${API_BASE}/auth/get-session`, { credentials: "include", headers: authHeaders() });
  if (!res.ok) return null;
  const session: { user: SessionUser } | null = await res.json();
  return session?.user ?? null;
}

export const updateUserProfile = (update: ProfileUpdate) => patch<UserProfile>("/users/me", update);
