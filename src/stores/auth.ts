import { create } from "zustand";
import type { ProfileUpdate, SessionUser } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { getStoredToken, setStoredToken } from "@/lib/api/base.js";
import { dbg } from "@/lib/debug.js";
import { signInWithCode } from "@/lib/setup-code.js";
import { needsUpgrade, passwordErrorText, passwordKeys, pinKdf, upgradeSignIn, type PasswordKeys } from "./password.js";

/** How long the session check at launch may take before sign-in says the server is out of reach. */
const SESSION_CHECK_TIMEOUT_MS = 10_000;
/** Why the sign-in page shows after the server ended this session. */
export const SESSION_ENDED_TEXT = "You were signed out. If your Athion password changed, sign in with the new one: this computer keeps your messages.";
/** How long a password sign-in's keys wait for the DM keys to start, at most (src/stores/crypto.ts). */
const SIGN_IN_KEYS_MS = 5 * 60_000;

interface AuthState {
  user: SessionUser | null;
  loading: boolean;
  error: string | null;
  /** A password is being checked: deriving its keys takes a moment. */
  signingIn: boolean;
  /** A setup code is being checked. */
  redeeming: boolean;
  initialize: () => Promise<void>;
  /**
   * Signs in with an email or username and the Athion password (which isn't sent, but once for an
   * account from before Athion's new scheme, which moves over on the way); whether it did.
   */
  passwordSignIn: (login: string, password: string) => Promise<boolean>;
  /** Signs in with the code someone was given (src/lib/setup-code.ts); whether it did. */
  redeemCode: (code: string) => Promise<boolean>;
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

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  loading: true,
  error: null,
  signingIn: false,
  redeeming: false,

  passwordSignIn: async (login, password) => {
    if (get().signingIn) return false;
    set({ error: null, signingIn: true });
    try {
      let keys = await passwordKeys(login, password);
      let result: Awaited<ReturnType<typeof api.passwordLogin>>;
      try {
        result = await api.passwordLogin({ login: login.trim(), authKey: keys.authKey });
      } catch (err) {
        if (!needsUpgrade(err)) throw err;
        // An account from before Athion's new scheme: it moves over now, with this same password,
        // and signs in with the keys it has from then on (docs/E2EE.md, "An account from before").
        ({ result, keys } = await upgradeSignIn(login.trim(), password));
      }
      pinKdf(result.user, keys.kdf, login);
      const { kdf: _kdf, ...derived } = keys;
      holdSignInKeys({ userId: result.user.id, keys: derived, vault: result.vault });
      set({ user: (await api.getSession()) ?? result.user, signingIn: false });
      return true;
    } catch (err) {
      dbg("auth", "password sign-in failed", err);
      set({ signingIn: false, error: passwordErrorText(err, "Wrong email, username or password.") });
      return false;
    }
  },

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
}));

useAuthStore.getState().initialize();
