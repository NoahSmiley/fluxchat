import { create } from "zustand";
import type { DMMessage } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { gateway } from "@/lib/ws.js";
import {
  ApprovalNeeded, DMKeyAccount, KEY_UNAVAILABLE, SendHeld, type AccountDevice, type DMKeyMode, type DMKeysApi, type KeyNotice,
} from "@/lib/dm-keys/account.js";
import { deviceInfo } from "@/lib/dm-keys/device.js";
import { derivePasswordKeys, ISSUED_KDF, newSalt } from "@/lib/password/derive.js";
import { sawVaultEpoch, vaultEpochSeen } from "@/lib/password/epoch.js";
import { PASSWORD_PROBLEM_TEXT, passwordProblem } from "@/lib/password/rules.js";
import { openVault, sealVault } from "@/lib/password/vault.js";
import { ApiError } from "@/lib/api/base.js";
import { forgetPasswordToken, holdsPasswordToken, passwordTokenHash, passwordTokenUsable } from "@/lib/setup-code.js";
import { takeSignInKeys, useAuthStore } from "@/stores/auth.js";
import { passwordErrorText, passwordKeys, pinKdf, vaultKey, type PasswordKeys } from "./password.js";

/** A key change confirmed in the app with the password (docs/E2EE.md, "A fresh sign-in"). */
type KeyChangeWhat = { kind: "remove"; deviceId: string; deviceName: string } | { kind: "start-over" };

export interface KeyChangeDialog {
  what: KeyChangeWhat;
  busy: boolean;
  error: string | null;
}

/**
 * Putting this computer's keys back on a server gone behind (docs/E2EE.md, "A server gone back"):
 * working out whether the password must confirm it (when the account key differs), asking, then
 * doing it.
 */
interface RestoreState {
  step: "checking" | "ask" | "working";
  /** The account key differs: the password confirms the change first. */
  password: boolean;
  error: string | null;
}

/**
 * DM keys (docs/E2EE.md, "Direct messages"): the signed-in account's key ring on this computer,
 * reading and sending, the Athion password that opens it on a new computer, the account's
 * computers, and other people's key changes. Calls have their own keys (src/lib/e2ee/).
 *
 * The password's keys, and the vault key V they open, are held only while one flow runs (signing
 * in, entering the password, confirming a change) and then dropped: nothing here keeps them.
 */
interface CryptoState {
  mode: DMKeyMode;
  /** Bumps whenever keys change, so open conversations decrypt again. */
  keysVersion: number;
  notices: Record<string, KeyNotice>;
  /**
   * A newer key backup version this computer couldn't trust: it kept its keys (docs/E2EE.md,
   * "Trusting a version"); one that changed a known computer's keys: it kept the keys it knew; or
   * a server whose latest version is older than this computer's ("A server gone back").
   */
  alert: DMKeyAccount["alert"];
  dismissAlert: () => void;
  /** Computers that joined the account since this one last looked. */
  joined: { id: string; name: string; platform: string }[];
  dismissJoined: () => void;
  /** After a removal from here: the computers that joined while the removed one was in. */
  joinedWhile: DMKeyAccount["joinedWhile"];
  /** A computer this one removed that the server's copy has back ("removal-lost"). */
  lostRemoval: DMKeyAccount["lostRemoval"];
  /** The server has an older copy of the keys than this computer (Put mine back), alert or not. */
  serverBehind: boolean;
  dismissJoinedWhile: () => void;
  /** Ready, but the account's keys still open with a 0.7 recovery key: the password moves them, once. */
  onRecoveryKey: boolean;
  /**
   * Ready, and the password was changed or reset since it was last entered here (Athion's vault
   * epoch, through the server, is ahead of this computer's) while this session lived on: the new
   * one moves the keys this computer holds to a new vault, before a reinstall could lose them
   * (docs/E2EE.md, "A password changed or reset").
   */
  resetByEmail: boolean;
  /** Asking for the new password after a reset by email: the dialog is open. */
  resetAsk: boolean;
  closeResetAsk: () => void;
  /**
   * Locked, and the password didn't open the account's keys here: no vault, or one whose key
   * doesn't open the latest backup (no computer has moved the keys to it yet). Another computer
   * that has them can; or this one starts over.
   */
  stuck: boolean;
  /** Finishing the DM keys with the keys of the password just signed in with. */
  finishing: boolean;
  /** Joined with a setup code and has no password yet: Flux asks for one before anything about DM keys. */
  needsPassword: boolean;
  /** Choosing that first password: the dialog is open. */
  choosing: boolean;
  /** "Later" on the notice asking for the password (to set up, or to move from a recovery key): until the app starts again. */
  askLater: boolean;
  later: () => void;
  openChoosePassword: () => void;
  closeChoosePassword: () => void;
  /** Removing a computer or starting over, confirmed with the password. */
  change: KeyChangeDialog | null;
  openChange: (what: KeyChangeWhat) => void;
  closeChange: () => void;
  /** Confirms the open change with the password, and makes it. */
  confirmChange: (password: string) => Promise<void>;
  restore: RestoreState | null;
  openRestore: () => void;
  closeRestore: () => void;
  /** Puts the keys back; with the password when the dialog asked for it. */
  restoreServer: (password?: string) => Promise<void>;

  initialize: () => Promise<void>;
  /** Signing out: forget the account's keys in memory (they stay on this computer). */
  reset: () => void;
  /** Retry after an error: fetch everyone's keys again and start over from the server. */
  retry: () => Promise<void>;
  decryptDM: (dmChannelId: string, otherUserId: string, message: Pick<DMMessage, "id" | "senderId" | "ciphertext" | "mlsEpoch" | "createdAt" | "fromOldApp">) => Promise<string>;
  encryptDM: (dmChannelId: string, otherUserId: string, text: string) => Promise<string>;
  /** DMs were opened: someone who joined with a code and has no password yet is asked to choose one. */
  dmsOpened: () => void;

  /**
   * The password, entered on this computer: unlocks it, sets the account up, or moves its keys to
   * the password (from a 0.7 recovery key, or after a reset by email). What went wrong, or null.
   */
  enterPassword: (password: string) => Promise<string | null>;
  /** A first password, for someone who joined with a code; then their DM keys with it. What went wrong, or null. */
  choosePassword: (password: string) => Promise<string | null>;
  /** A new password; the vault is sealed again with it. What went wrong, or null. */
  changePassword: (current: string, next: string) => Promise<string | null>;
  devices: () => Promise<AccountDevice[]>;

  /**
   * Accepts `keyId` for them: the key they were shown with (a notice's, or the code's). `verified`
   * when the codes were compared and matched. False if that isn't their key any more.
   */
  acknowledge: (userId: string, keyId: string, verified?: boolean) => Promise<boolean>;
  safetyCode: (otherUserId: string) => Promise<string | null>;
  /** The safety code with the key of theirs it is for, and whether codes were compared for that key. */
  safetyCodeFor: (otherUserId: string) => Promise<{ code: string; keyId: string; verified: boolean } | null>;
  /** Re-shares earlier messages, sealed to `keyId`, which must be the key accepted for them. */
  reshare: (dmChannelId: string, otherUserId: string, keyId: string) => Promise<void>;
  receiveShares: (dmChannelId: string, otherUserId: string) => Promise<void>;
}

const realApi: DMKeysApi = {
  setPublicKey: (key) => api.setPublicKey(key),
  getPublicKey: (userId) => api.getPublicKey(userId),
  getPublicKeys: (userId) => api.getPublicKeys(userId),
  getKeyBackup: (version) => api.getKeyBackup(version),
  listKeyBackups: () => api.listKeyBackups(),
  putKeyBackup: (write, grant) => api.putKeyBackup(write, grant),
  touchDevice: (id, claim) => api.touchDevice(id, claim),
  listDevices: () => api.listDevices(),
  sessionHash: () => api.sessionHash(),
  shareKeys: (dm, data) => api.shareKeys(dm, data),
  getKeyShares: (dm) => api.getKeyShares(dm),
};

let account: DMKeyAccount | null = null;
/** How often a running app asks the server for the vault's epoch, besides each start and reconnect. */
const VAULT_CHECK_MS = 10 * 60_000;
/** The newest vault epoch Athion reported for the signed-in account. */
let athionEpoch = 0;
/** The epoch the reset dialog last opened for: once each, until the app starts again. */
let askedResetAt = -1;
let vaultTimer: ReturnType<typeof setInterval> | undefined;
/** Asked this session to choose a first password: not again until the app starts again. */
let askedToChoose = false;
let changeAttempt = 0;
let restoreAttempt = 0;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : "Something went wrong. Try again.";
}

const statusOf = (e: unknown) => (typeof e === "object" && e !== null ? (e as { status?: unknown }).status : undefined);

/** The signed-in person's email (what Athion knows the account by here) and username. */
function signedIn(): { id: string; email: string; username: string } | null {
  const user = useAuthStore.getState().user;
  return user?.email ? user : null;
}

/** The password confirms `binding` (crates/server reauth): a grant for that one change, and the vault. */
async function confirmed(keys: PasswordKeys, binding: api.KeyChange): Promise<{ vault: api.DmVault; grant: string }> {
  const { vault, grant } = await api.passwordConfirm({ authKey: keys.authKey, binding });
  if (!grant) throw new Error("Athion didn't confirm the change. Try again.");
  return { vault, grant };
}

/**
 * Runs a key change with the grant the password gets for `binding`; once more, with a new grant
 * from the same keys, if that one ran out first (a grant lasts a few minutes and works once).
 */
async function withGrant(keys: PasswordKeys, binding: api.KeyChange, run: (grant: string, vault: api.DmVault) => Promise<void>) {
  const first = await confirmed(keys, binding);
  try {
    await run(first.grant, first.vault);
  } catch (e) {
    if (!(e instanceof ApprovalNeeded)) throw e;
    const again = await confirmed(keys, binding);
    await run(again.grant, again.vault);
  }
}

/** Setting up, which seals the first backup with V: the grant, then V from the account's vault (or a new vault). */
async function setUpKeys(keys: PasswordKeys, binding: api.KeyChange, run: (vaultKey: string, grant: string) => Promise<void>): Promise<void> {
  let opened: string | null = null;
  await withGrant(keys, binding, async (grant, vault) => run((opened ??= await vaultKey(keys, vault)), grant));
}

/**
 * Puts `next` in the account's vault, sealed with the password's unlockKey: in place of the vault
 * as it is (`vault`), or as its first where there is none. Nothing to do if it holds `next`
 * already (a change tried again). The vault as it is now, and whether this replaced one.
 */
async function putVault(keys: PasswordKeys, vault: api.DmVault, next: string): Promise<{ now: api.DmVault; replaced: boolean }> {
  const dmVault = await sealVault(next, keys.unlockKey);
  if (!vault.dmVault) return { now: { dmVault, epoch: (await api.passwordVault({ authKey: keys.authKey, dmVault, epoch: vault.epoch })).epoch }, replaced: false };
  if ((await openVault(vault.dmVault, keys.unlockKey).catch(() => null)) === next) return { now: vault, replaced: false };
  const { epoch } = await api.passwordVaultReplace({ authKey: keys.authKey, dmVault, current: vault.dmVault });
  return { now: { dmVault, epoch }, replaced: true };
}

/**
 * A key change (removing a computer, starting over), which makes a new vault key with the new
 * account key (prepareKeyChange): the grant for it, the new vault key put in the vault in place of
 * the old one (which a password that got out, or anyone who once had the vault, would go on
 * opening), then the change, sealed with it. If the change fails after the vault was replaced
 * (and didn't land after all), the old vault goes back, so the vault opens the account's latest
 * version as before; if even that fails, this computer moves its keys to the new one. The
 * vault's epoch.
 */
async function changeKeys(a: DMKeyAccount, keys: PasswordKeys, binding: api.KeyChange, run: (grant: string) => Promise<string>): Promise<number> {
  const next = a.preparedVaultKey;
  if (!next) throw new Error("Something went wrong. Try again.");
  let epoch = 0;
  let undo: { was: string; now: string } | null = null;
  try {
    await withGrant(keys, binding, async (grant, vault) => {
      const put = await putVault(keys, vault, next);
      epoch = put.now.epoch;
      if (put.replaced) undo = { was: vault.dmVault!, now: put.now.dmVault! };
      await run(grant);
    });
  } catch (e) {
    const replaced = undo as { was: string; now: string } | null;
    if (replaced && !(await a.sealedWith(next).catch(() => false))) {
      const back = await api.passwordVaultReplace({ authKey: keys.authKey, dmVault: replaced.was, current: replaced.now }).then(() => true, () => false);
      if (!back) await a.anchor(next).catch((err) => dbg("crypto", "Moving the keys to the new vault failed:", err));
    }
    throw e;
  }
  return epoch;
}

/**
 * Finishes this computer's DM keys with the password's keys and the account's vault, by mode:
 * - unset: sets the account up, its backup sealed with V (from the vault, or a new vault).
 * - locked: opens the vault and unlocks with V. "stuck" with no vault, or one whose V doesn't
 *   open the latest backup (a 0.7 recovery key no computer has moved yet; a reset by email).
 * - ready: seals the backup with V where it isn't yet (moving from a recovery key, or after a
 *   reset by email), silently. A newer version this computer couldn't trust (another computer
 *   started over) is taken in first, if V opens it.
 */
async function finishKeys(a: DMKeyAccount, keys: PasswordKeys, vault: api.DmVault, again = false): Promise<"done" | "stuck"> {
  if (a.mode === "unset") {
    try {
      await setUpKeys(keys, { action: "setup", keyId: await a.prepareSetup() }, (v, grant) => a.setUp(v, grant));
    } catch (e) {
      // Set up on another computer meanwhile: this one goes on as it finds the account now.
      if (a.mode === "unset" || again) throw e;
      return finishKeys(a, keys, (await api.passwordConfirm({ authKey: keys.authKey })).vault, true);
    }
    return "done";
  }
  if (a.mode === "locked") {
    if (!vault.dmVault) return "stuck";
    const result = await a.unlock(await openVault(vault.dmVault, keys.unlockKey));
    return result.ok ? "done" : "stuck";
  }
  if (a.mode === "ready") {
    const v = await vaultKey(keys, vault);
    if (a.alert === "untrusted-backup" && (await a.unlock(v)).ok) return "done";
    await a.anchor(v);
  }
  return "done";
}

export const useCryptoStore = create<CryptoState>((set, get) => {
  const sync = () => {
    if (!account) return;
    set((s) => ({
      mode: account!.mode, notices: Object.fromEntries(account!.notices), alert: account!.alert, joined: [...account!.joined],
      joinedWhile: account!.joinedWhile, lostRemoval: account!.lostRemoval, serverBehind: account!.serverBehind,
      onRecoveryKey: account!.onRecoveryKey, stuck: s.stuck && account!.mode === "locked",
      resetByEmail: s.resetByEmail && account!.mode === "ready",
      keysVersion: s.keysVersion + 1,
    }));
  };

  /** The account of whoever is signed in, made on first use. */
  const current = (): DMKeyAccount | null => {
    const userId = useAuthStore.getState().user?.id;
    if (!userId) return null;
    if (account?.userId !== userId) account = new DMKeyAccount(userId, realApi, indexedDB, deviceInfo, sync);
    return account;
  };

  /**
   * Whether this computer asks for the new password: it holds the account's keys, and Athion's
   * vault epoch is past the one the password was last entered at here. The dialog opens once for
   * each new epoch; the notices ask until it is entered.
   */
  const reckonReset = (a: DMKeyAccount) => {
    if (account !== a) return;
    const behind = a.mode === "ready" && athionEpoch > vaultEpochSeen(a.userId);
    if (behind && athionEpoch > askedResetAt) {
      askedResetAt = athionEpoch;
      set({ resetByEmail: true, resetAsk: true });
    } else if (behind !== get().resetByEmail) {
      set(behind ? { resetByEmail: true } : { resetByEmail: false, resetAsk: false });
    }
  };

  /** The password was entered here at `epoch`, and the keys finished with its V. */
  const entered = (a: DMKeyAccount, epoch: number) => {
    if (a.mode !== "ready") return;
    sawVaultEpoch(a.userId, epoch);
    reckonReset(a);
  };

  /**
   * Asks the server for the vault's epoch (on every start and reconnect, and every ten minutes):
   * a password changed or reset moves it on. A 401 means the session ended (the password changed,
   * here or on athion.me): this computer is signed out, its keys kept, and asked to sign in again.
   * Unanswered otherwise, nothing changes.
   */
  const checkVault = async (a: DMKeyAccount) => {
    if (a.mode === "starting" || !signedIn()) return;
    let epoch: number;
    try {
      ({ epoch } = await api.passwordVaultStatus());
    } catch (e) {
      dbg("crypto", "Checking the vault's epoch failed:", e);
      if (account === a && e instanceof ApiError && e.status === 401) useAuthStore.getState().sessionEnded();
      return;
    }
    if (a.mode !== "ready") return;
    if (account !== a || !Number.isSafeInteger(epoch)) return;
    athionEpoch = Math.max(athionEpoch, epoch);
    reckonReset(a);
  };

  /** Flow D: the DM keys with the password's keys, saying when this computer is stuck. */
  const finish = async (a: DMKeyAccount, keys: PasswordKeys, vault: api.DmVault) => {
    try {
      const outcome = await finishKeys(a, keys, vault);
      if (account === a) set({ stuck: outcome === "stuck" && a.mode === "locked" });
      // The epoch the vault had when the password was entered, never a later one: a reset meanwhile
      // still asks.
      if (outcome === "done") entered(a, vault.epoch);
    } finally {
      sync();
    }
  };

  /** Someone who joined with a code: whether Athion still takes their password token, so they choose a password first. */
  const checkFirstPassword = async (a: DMKeyAccount) => {
    if (!holdsPasswordToken(a.userId)) {
      if (get().needsPassword) set({ needsPassword: false });
      return;
    }
    const usable = await passwordTokenUsable(a.userId);
    if (account !== a) return;
    set({ needsPassword: usable });
    if (usable && !askedToChoose) {
      askedToChoose = true;
      set({ choosing: true });
    }
  };

  return {
    mode: "starting",
    keysVersion: 0,
    notices: {},
    alert: null,
    joined: [],
    joinedWhile: null,
    lostRemoval: null,
    serverBehind: false,
    onRecoveryKey: false,
    resetByEmail: false,
    resetAsk: false,
    stuck: false,
    finishing: false,
    needsPassword: false,
    choosing: false,
    askLater: false,
    change: null,
    restore: null,

    initialize: async () => {
      const a = current();
      if (!a) return;
      try {
        await a.start();
      } catch (e) {
        dbg("crypto", "DM keys failed to start:", e);
      }
      sync();
      // Just signed in with the password: the DM keys finish with its keys, without asking again.
      const held = a.mode === "starting" ? null : takeSignInKeys(a.userId);
      if (held) {
        set({ finishing: true });
        try {
          await finish(a, held.keys, held.vault);
        } catch (e) {
          dbg("crypto", "Finishing the DM keys after signing in failed:", e);
        } finally {
          if (account === a) set({ finishing: false });
        }
      }
      await checkFirstPassword(a).catch((e) => dbg("crypto", "Checking the password token failed:", e));
      // A reset by email while this computer slept, or while it ran: it asks for the new password.
      clearInterval(vaultTimer);
      vaultTimer = setInterval(() => {
        if (account === a) void checkVault(a);
      }, VAULT_CHECK_MS);
      await checkVault(a);
    },

    reset: () => {
      account = null;
      askedToChoose = false;
      athionEpoch = 0;
      askedResetAt = -1;
      clearInterval(vaultTimer);
      changeAttempt++;
      restoreAttempt++;
      set({
        mode: "starting", notices: {}, alert: null, joined: [], joinedWhile: null, lostRemoval: null, serverBehind: false, onRecoveryKey: false,
        resetByEmail: false, resetAsk: false, stuck: false, finishing: false, needsPassword: false, choosing: false, askLater: false, change: null, restore: null,
        keysVersion: get().keysVersion + 1,
      });
    },

    retry: async () => {
      const a = current();
      if (!a) return;
      a.clearCaches();
      await get().initialize();
    },

    decryptDM: async (dmChannelId, otherUserId, message) => {
      const a = current();
      return a ? a.decrypt(dmChannelId, otherUserId, message) : KEY_UNAVAILABLE;
    },

    encryptDM: async (dmChannelId, otherUserId, text) => {
      const a = current();
      if (!a) throw new Error("Not signed in");
      if (get().notices[otherUserId]?.kind === "changed") throw new SendHeld();
      return a.encrypt(dmChannelId, otherUserId, text);
    },

    dmsOpened: () => {
      if (get().needsPassword && !askedToChoose) {
        askedToChoose = true;
        set({ choosing: true });
      }
    },

    later: () => set({ askLater: true }),
    closeResetAsk: () => set({ resetAsk: false }),
    openChoosePassword: () => set({ choosing: true }),
    closeChoosePassword: () => set({ choosing: false }),

    enterPassword: async (password) => {
      const a = current();
      const user = signedIn();
      if (!a || !user) return "You're not signed in.";
      try {
        const keys = await passwordKeys(user.email, password);
        const { vault } = await api.passwordConfirm({ authKey: keys.authKey });
        pinKdf(user.email, keys.kdf);
        await finish(a, keys, vault);
        return null;
      } catch (e) {
        dbg("crypto", "Entering the password failed:", e);
        return passwordErrorText(e);
      }
    },

    choosePassword: async (password) => {
      const a = current();
      const user = signedIn();
      if (!user) return "You're not signed in.";
      const problem = passwordProblem(password, user);
      if (problem) return PASSWORD_PROBLEM_TEXT[problem];
      const passwordToken = await passwordTokenHash(user.id);
      if (!passwordToken) {
        set({ needsPassword: false });
        return "This computer can no longer choose your password. Enter the one you chose.";
      }
      let keys: PasswordKeys;
      try {
        const salt = newSalt();
        keys = await derivePasswordKeys(password, salt, ISSUED_KDF);
        await api.passwordFirst({ passwordToken, salt, kdf: ISSUED_KDF, authKey: keys.authKey, webKeyHash: keys.webKeyHash });
        pinKdf(user.email, ISSUED_KDF);
      } catch (e) {
        dbg("crypto", "Choosing a password failed:", e);
        const status = statusOf(e);
        if (status === 409 || status === 410) {
          forgetPasswordToken(user.id);
          set({ needsPassword: false });
          return status === 409
            ? "Your account already has a password. Close this and enter it to unlock your messages."
            : "This computer can no longer choose your password. Ask whoever added you for a new code.";
        }
        return passwordErrorText(e);
      }
      forgetPasswordToken(user.id);
      set({ needsPassword: false });
      // Then the DM keys, with the same keys: nothing more to type.
      if (a) {
        try {
          const { vault } = await api.passwordConfirm({ authKey: keys.authKey });
          await finish(a, keys, vault);
        } catch (e) {
          dbg("crypto", "Finishing the DM keys with the new password failed:", e);
        }
      }
      set({ choosing: false });
      return null;
    },

    changePassword: async (currentPassword, next) => {
      const user = signedIn();
      if (!user) return "You're not signed in.";
      const problem = passwordProblem(next, user);
      if (problem) return PASSWORD_PROBLEM_TEXT[problem];
      if (next === currentPassword) return "That's your current password. Choose a new one.";
      const wrong = "Your current password isn't right.";
      let fresh: PasswordKeys;
      let epoch: number;
      try {
        const old = await passwordKeys(user.email, currentPassword);
        const salt = newSalt();
        fresh = await derivePasswordKeys(next, salt, ISSUED_KDF);
        // Athion drops the vault (V goes with the old password: whoever had it opens nothing
        // written from now on) and moves its epoch on; the server signs out every other session.
        ({ epoch } = await api.passwordChange({ oldAuthKey: old.authKey, salt, kdf: ISSUED_KDF, authKey: fresh.authKey, webKeyHash: fresh.webKeyHash }));
        pinKdf(user.email, ISSUED_KDF);
      } catch (e) {
        dbg("crypto", "Changing the password failed:", e);
        return passwordErrorText(e, wrong);
      }
      // This computer, holding the keys, makes the new vault at once and moves them to it; the
      // others are asked for the new password when they sign in again.
      const a = current();
      if (a?.mode === "ready") {
        try {
          await finish(a, fresh, { dmVault: null, epoch });
        } catch (e) {
          dbg("crypto", "Moving the keys to the new password's vault failed:", e);
          return "Your password changed, but this computer couldn't move your messages to it yet. Enter it in Settings, Privacy.";
        }
      }
      return null;
    },

    devices: async () => current()?.devices() ?? [],

    openChange: (what) => {
      changeAttempt++;
      set({ change: { what, busy: false, error: null } });
    },

    closeChange: () => {
      changeAttempt++;
      set({ change: null });
    },

    confirmChange: async (password) => {
      const a = current();
      const user = signedIn();
      const dialog = get().change;
      if (!a || !user || !dialog || dialog.busy) return;
      const attempt = ++changeAttempt;
      const still = () => attempt === changeAttempt && get().change !== null;
      set({ change: { ...dialog, busy: true, error: null } });
      try {
        const keys = await passwordKeys(user.email, password);
        const what = dialog.what;
        // The change seals the keys with the new vault key, as entering the password does.
        if (what.kind === "remove") {
          const binding = { action: "remove" as const, deviceId: what.deviceId, keyId: await a.prepareKeyChange() };
          entered(a, await changeKeys(a, keys, binding, (grant) => a.removeDevice(what.deviceId, grant)));
        } else {
          const binding = { action: "start-over" as const, keyId: await a.prepareKeyChange() };
          entered(a, await changeKeys(a, keys, binding, (grant) => a.startOver(grant)));
          set({ stuck: false });
        }
        pinKdf(user.email, keys.kdf);
        if (still()) set({ change: null });
      } catch (e) {
        dbg("crypto", "Key change failed:", e);
        if (still()) set({ change: { ...dialog, busy: false, error: passwordErrorText(e) } });
      }
      sync();
    },

    openRestore: () => {
      const a = current();
      if (!a) return;
      const attempt = ++restoreAttempt;
      set({ restore: { step: "checking", password: false, error: null } });
      // A change of the account key needs the password; putting back the same key doesn't.
      void a.restoreChange().then(
        (change) => attempt === restoreAttempt && set({ restore: { step: "ask", password: !!change, error: null } }),
        (e) => attempt === restoreAttempt && set({ restore: { step: "ask", password: false, error: errorText(e) } }),
      );
    },

    closeRestore: () => {
      restoreAttempt++;
      set({ restore: null });
    },

    restoreServer: async (password) => {
      const a = current();
      const user = signedIn();
      const dialog = get().restore;
      if (!a || !user || !dialog || dialog.step !== "ask") return;
      const attempt = ++restoreAttempt;
      const still = () => attempt === restoreAttempt && !!get().restore;
      set({ restore: { ...dialog, step: "working", error: null } });
      try {
        const change = await a.restoreChange();
        if (change && !password) {
          if (still()) set({ restore: { step: "ask", password: true, error: "Enter your password to confirm it's you." } });
          return;
        }
        if (change) await withGrant(await passwordKeys(user.email, password!), change, (grant) => a.restoreServer(grant));
        else await a.restoreServer();
        if (still()) set({ restore: null });
      } catch (e) {
        dbg("crypto", "Putting the keys back failed:", e);
        if (still()) set({ restore: { ...dialog, step: "ask", error: passwordErrorText(e) } });
      } finally {
        sync();
      }
    },

    acknowledge: async (userId, keyId, verified = false) => {
      const accepted = (await current()?.acknowledge(userId, keyId, verified)) ?? false;
      sync();
      return accepted;
    },

    safetyCode: async (otherUserId) => current()?.safetyCode(otherUserId) ?? null,

    dismissAlert: () => {
      current()?.dismissAlert();
      set({ alert: null });
    },

    dismissJoined: () => {
      current()?.dismissJoined();
      set({ joined: [] });
    },

    dismissJoinedWhile: () => {
      current()?.dismissJoinedWhile();
      set({ joinedWhile: null });
    },

    safetyCodeFor: async (otherUserId) => current()?.safetyCodeFor(otherUserId) ?? null,

    reshare: async (dmChannelId, otherUserId, keyId) => {
      await current()?.reshare(dmChannelId, otherUserId, keyId);
    },

    receiveShares: async (dmChannelId, otherUserId) => {
      const a = current();
      if (a && (await a.receiveShares(dmChannelId, otherUserId))) sync();
    },
  };
});

gateway.on((event) => {
  const a = account;
  if (!a) return;
  switch (event.type) {
    case "dm_key_changed":
      void a.theirKeyChanged(event.userId);
      return;
    case "dm_key_backup_changed":
      void a.backupChanged(event.version).catch((e) => dbg("crypto", "Reading the new key backup failed:", e));
      return;
  }
});

// Signing out forgets the keys in memory; another account signing in gets its own ring.
useAuthStore.subscribe((state, prev) => {
  if (prev.user && state.user?.id !== prev.user.id) useCryptoStore.getState().reset();
});
