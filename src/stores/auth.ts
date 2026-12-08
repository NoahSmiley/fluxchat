import { create } from "zustand";
import { athionLoginUrl } from "@/lib/athion.js";
import type { ProfileUpdate, SessionUser } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { signInWithCode } from "@/lib/setup-code.js";
import { openExternal } from "@/lib/tauri.js";

const SSO_POLL_INTERVAL_MS = 2_000;
const SSO_TIMEOUT_MS = 10 * 60_000;
/** How long the session check at launch may take before sign-in says the server is out of reach. */
const SESSION_CHECK_TIMEOUT_MS = 10_000;

interface AuthState {
  user: SessionUser | null;
  loading: boolean;
  error: string | null;
  ssoPolling: boolean;
  ssoCode: string | null;
  /** A setup code is being checked. */
  redeeming: boolean;
  initialize: () => Promise<void>;
  /** Signs in with the code someone was given (src/lib/setup-code.ts); whether it did. */
  redeemCode: (code: string) => Promise<boolean>;
  startSSO: () => Promise<void>;
  cancelSSO: () => void;
  localSignIn: (username: string) => Promise<void>;
  logout: () => Promise<void>;
  updateProfile: (update: ProfileUpdate) => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  loading: true,
  error: null,
  ssoPolling: false,
  ssoCode: null,
  redeeming: false,

  redeemCode: async (code) => {
    set({ error: null, redeeming: true });
    try {
      await signInWithCode(code);
      set({ user: await api.getSession(), redeeming: false });
      return true;
    } catch (err) {
      dbg("auth", "setup code failed", err);
      set({ redeeming: false, error: err instanceof Error ? err.message : "That code didn't work. Try again." });
      return false;
    }
  },

  // A server that takes the connection but never answers would keep the loading screen up for
  // good: after SESSION_CHECK_TIMEOUT_MS the app lands on sign-in and says why. A late answer is
  // dropped, so it can't sign you in from under the sign-in page.
  initialize: async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), SESSION_CHECK_TIMEOUT_MS);
    });
    try {
      const session = await Promise.race([api.getSession(), timedOut]);
      if (session === "timeout") dbg("auth", "the session check got no answer");
      set(session === "timeout"
        ? { user: null, loading: false, error: "Can't reach the server" }
        : { user: session ?? null, loading: false });
    } catch (err) {
      dbg("auth", "initialize failed", err);
      set({ user: null, loading: false, error: "Can't reach the server" });
    } finally {
      clearTimeout(timer);
    }
  },

  // Login happens in the system browser; we poll the server until it reports the
  // code as redeemed (or expired), which also stores the session token.
  startSSO: async () => {
    set({ error: null, ssoPolling: true, ssoCode: null });
    const finish = (result: Partial<AuthState>) => set({ ssoPolling: false, ssoCode: null, ...result });

    let code: string;
    try {
      const sso = await api.ssoInitiate();
      if (!get().ssoPolling) return;
      code = sso.code;
      set({ ssoCode: code });
      await openExternal(athionLoginUrl(code));
    } catch (err) {
      finish({ error: err instanceof Error ? err.message : "Failed to start login" });
      return;
    }

    const deadline = Date.now() + SSO_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await sleep(SSO_POLL_INTERVAL_MS);
      // Cancelled, or superseded by a newer login attempt.
      if (get().ssoCode !== code) return;
      try {
        const result = await api.ssoPoll(code);
        if (result.token && result.user) {
          finish({ user: await api.getSession() });
          return;
        }
        if (result.status === "expired") {
          finish({ error: "Login expired. Please try again." });
          return;
        }
      } catch (err) {
        dbg("auth", "SSO poll failed, retrying", err);
      }
    }
    finish({ error: "Login timed out. Please try again." });
  },

  cancelSSO: () => set({ ssoPolling: false, ssoCode: null, error: null }),

  localSignIn: async (username) => {
    set({ error: null });
    try {
      await api.localSignIn(username);
      set({ user: await api.getSession() });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : "Local sign-in failed" });
    }
  },

  logout: async () => {
    try {
      await api.signOut();
    } catch (err) {
      dbg("auth", "sign-out request failed", err);
    }
    set({ user: null });
  },

  updateProfile: async (update) => {
    // Presence is owned by setMyStatus; don't let the profile response roll it back.
    const { status: _status, ...profile } = await api.updateUserProfile(update);
    const { user } = get();
    if (user) set({ user: { ...user, ...profile } });
  },
}));

useAuthStore.getState().initialize();
