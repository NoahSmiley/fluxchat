import { create } from "zustand";
import type { ProfileUpdate, SessionUser } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { getStoredToken, setStoredToken } from "@/lib/api/base.js";
import { dbg } from "@/lib/debug.js";
import type { Kdf } from "@/lib/password/derive.js";
import { newPasswordKeys, passwordErrorText, passwordKeys, pinKdf, type PasswordKeys } from "./password.js";

/** How long the session check at launch may take before sign-in says the server is out of reach. */
const SESSION_CHECK_TIMEOUT_MS = 10_000;
/** Why the sign-in page shows after the server ended this session. */
export const SESSION_ENDED_TEXT = "You were signed out. If your password changed, sign in with the new one: this computer keeps your messages.";
/** How long a password sign-in's keys wait for the DM keys to start, at most (src/stores/crypto.ts). */
const SIGN_IN_KEYS_MS = 5 * 60_000;

interface AuthState {
  user: SessionUser | null;
  loading: boolean;
  error: string | null;
  /** A password is being checked: deriving its keys takes a moment. */
  signingIn: boolean;
  /** A code is being checked. */
  checkingCode: boolean;
  initialize: () => Promise<void>;
  /**
   * Signs in with a username and password (which isn't sent); whether it did.
   */
  passwordSignIn: (login: string, password: string) => Promise<boolean>;
  /** What the code someone was given is for (it stays unused), or null when it doesn't work. */
  checkCode: (code: string) => Promise<api.CodePurpose | null>;
  /**
   * Uses the code: an account named `username` with this password, or the new password of the
   * account it is for. Signs in with it; whether it did.
   */
  redeemCode: (code: string, purpose: api.CodePurpose, username: string, password: string) => Promise<boolean>;
  /** Clears what the last sign-in said went wrong. */
  clearError: () => void;
  localSignIn: (username: string) => Promise<void>;
  logout: () => Promise<void>;
  /** The server ended this session (the password changed): signed out here, keys kept, and told why. */
  sessionEnded: () => void;
  updateProfile: (update: ProfileUpdate) => Promise<void>;
}

/**
 * The password's keys and the account's vault from the last password sign-in, for the DM keys to
 * finish with as soon as they start (takeSignInKeys), so the password isn't asked for twice. In
 * memory only, and only for a few minutes.
 */
let signedInWith: { userId: string; keys: PasswordKeys; vault: api.DmVault } | null = null;
let signedInTimer: ReturnType<typeof setTimeout> | undefined;

function holdSignInKeys(held: typeof signedInWith) {
  clearTimeout(signedInTimer);
  signedInWith = held;
  if (held) signedInTimer = setTimeout(() => holdSignInKeys(null), SIGN_IN_KEYS_MS);
}

/** The keys `userId` just signed in with, once: then they are forgotten here. */
export function takeSignInKeys(userId: string): { keys: PasswordKeys; vault: api.DmVault } | null {
  const held = signedInWith;
  holdSignInKeys(null);
  return held?.userId === userId ? { keys: held.keys, vault: held.vault } : null;
}

export const useAuthStore = create<AuthState>((set, get) => {
  /** The server signed this app in with the password's keys: the DM keys finish with them, and the cost is pinned. */
  const signedIn = async (result: { user: SessionUser; vault: api.DmVault }, keys: PasswordKeys, kdf: Kdf, login: string) => {
    pinKdf(result.user, kdf, login);
    holdSignInKeys({ userId: result.user.id, keys, vault: result.vault });
    // It has signed in by now: failing to hear more of the account isn't failing to, and a code is used.
    const session = await api.getSession().catch(() => null);
    set({ user: session ?? result.user, signingIn: false });
  };

  return {
    user: null,
    loading: true,
    error: null,
    signingIn: false,
    checkingCode: false,

    passwordSignIn: async (login, password) => {
      if (get().signingIn) return false;
      set({ error: null, signingIn: true });
      try {
        const { kdf, ...keys } = await passwordKeys(login, password);
        const result = await api.passwordLogin({ login: login.trim(), authKey: keys.authKey });
        await signedIn(result, keys, kdf, login);
        return true;
      } catch (err) {
        dbg("auth", "password sign-in failed", err);
        set({ signingIn: false, error: passwordErrorText(err, "Wrong username or password.") });
        return false;
      }
    },

    checkCode: async (code) => {
      if (get().checkingCode) return null;
      set({ error: null, checkingCode: true });
      try {
        return await api.checkCode(code);
      } catch (err) {
        dbg("auth", "checking a code failed", err);
        set({ error: passwordErrorText(err) });
        return null;
      } finally {
        set({ checkingCode: false });
      }
    },

    redeemCode: async (code, purpose, username, password) => {
      if (get().signingIn) return false;
      set({ error: null, signingIn: true });
      try {
        const { keys, credentials } = await newPasswordKeys(password);
        const result = purpose.kind === "invite"
          ? await api.joinWithCode({ code, username: username.trim(), ...credentials })
          : await api.resetWithCode({ code, ...credentials });
        await signedIn(result, keys, credentials.kdf, result.user.username);
        return true;
      } catch (err) {
        dbg("auth", "using a code failed", err);
        set({ signingIn: false, error: passwordErrorText(err) });
        return false;
      }
    },

    clearError: () => set({ error: null }),

    // A server that takes the connection but never answers would keep the loading screen up for
    // good: after SESSION_CHECK_TIMEOUT_MS the app lands on sign-in and says why. A late answer is
    // dropped, so it can't sign you in from under the sign-in page.
    initialize: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), SESSION_CHECK_TIMEOUT_MS);
      });
      // A session this computer kept that the server no longer takes was ended there (the password
      // changed): the sign-in page says so. The keys stay on this computer.
      const hadSession = !!getStoredToken();
      try {
        const session = await Promise.race([api.getSession(), timedOut]);
        if (session === "timeout") dbg("auth", "the session check got no answer");
        if (session === null && hadSession) setStoredToken(null);
        set(session === "timeout"
          ? { user: null, loading: false, error: "Can't reach the server" }
          : { user: session ?? null, loading: false, ...(session === null && hadSession && { error: SESSION_ENDED_TEXT }) });
      } catch (err) {
        dbg("auth", "initialize failed", err);
        set({ user: null, loading: false, error: "Can't reach the server" });
      } finally {
        clearTimeout(timer);
      }
    },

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
      holdSignInKeys(null);
      try {
        await api.signOut();
      } catch (err) {
        dbg("auth", "sign-out request failed", err);
      }
      set({ user: null });
    },

    sessionEnded: () => {
      holdSignInKeys(null);
      setStoredToken(null);
      set({ user: null, error: SESSION_ENDED_TEXT });
    },

    updateProfile: async (update) => {
      // Presence is owned by setMyStatus; don't let the profile response roll it back.
      const { status: _status, ...profile } = await api.updateUserProfile(update);
      const { user } = get();
      if (user) set({ user: { ...user, ...profile } });
    },
  };
});

useAuthStore.getState().initialize();
