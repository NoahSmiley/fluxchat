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
