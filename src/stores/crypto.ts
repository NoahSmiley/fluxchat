import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import type { DMMessage } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { gateway } from "@/lib/ws.js";
import {
  ApprovalNeeded, DMKeyAccount, KEY_UNAVAILABLE, SendHeld, type AccountDevice, type DMKeyMode, type DMKeysApi, type KeyNotice,
  type UnlockResult,
} from "@/lib/dm-keys/account.js";
import { deviceInfo } from "@/lib/dm-keys/device.js";
import {
  LINK_TIMEOUT_MS, LinkCodeMismatch, LinkCommitmentMismatch, LinkConfirmMismatch, LinkRequester, LinkResponder, parseLinkMessage,
  type ConfirmedLink, type LinkMessage,
} from "@/lib/dm-keys/link.js";
import { generateRecoveryKey } from "@/lib/dm-keys/recovery-key.js";
import { athionLoginUrl } from "@/lib/athion.js";
import { choosePasswordFragment, setupCodeGrant } from "@/lib/setup-code.js";
import { openExternal } from "@/lib/tauri.js";
import { useAuthStore } from "@/stores/auth.js";

/** What a freshly made recovery key is for, once the person has saved it. */
export type RecoveryPurpose =
  | { kind: "setup" }
  | { kind: "replace" }
  | { kind: "start-over" }
  | { kind: "remove"; deviceId: string; deviceName: string };

/**
 * The fresh Athion approval a key change needs (starting over, removing a computer; docs/E2EE.md,
 * "A fresh sign-in"): asking, waiting for the browser, or given, with the server's grant.
 */
export type Approval =
  | { step: "ask"; error: string | null }
  | { step: "waiting" }
  | { step: "approved"; grant: string };

export interface RecoveryDialog {
  purpose: RecoveryPurpose;
  digits: string;
  busy: boolean;
  error: string | null;
  /** For a key change, its approval, asked for first; null for the rest. */
  approval: Approval | null;
  /** The approval ran out by the end: finish as soon as it is given again. */
  finishWhenApproved?: boolean;
  /**
   * Where the person chose to save the key file (the shell keeps the path behind `token`), and
   * its text: written only once the change is done, so neither a key that never became valid nor
   * the loss of the old key's file can come of it.
   */
  file?: { token: string; path: string; contents: string } | null;
  /** The change is done but its file couldn't be written: the key stays on screen. */
  done?: boolean;
}

/**
 * Linking (docs/E2EE.md, "Linking a computer"). The new computer waits for one of the account's
 * computers where Add a computer is open, then shows its code. The old one, once asked, waits
 * for a request, then for the person to type that code (`attempts` wrong ones so far), then
 * shows its own code (`confirmCode`), which the person types on the new one (`confirm`) before
 * the new one takes anything.
 */
export type LinkState =
  | { role: "new"; step: "waiting" | "code" | "confirm" | "joining" | "done" | "failed"; code: string | null; attempts: number; error: string | null }
  | {
    role: "old";
    step: "listening" | "connecting" | "code" | "sending" | "show" | "done" | "refused" | "failed";
    attempts: number;
    confirmCode: string | null;
    error: string | null;
  };

/** Wrong codes typed on either computer before linking stops. */
const LINK_CODE_ATTEMPTS = 3;

/**
 * DM keys (docs/E2EE.md, "Direct messages"): the signed-in account's key ring on this computer,
 * reading and sending, the recovery key, linking, computers, and other people's key changes.
 * Calls have their own keys (src/lib/e2ee/).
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
  /** Putting this computer's key backup version back on a server that has gone behind. */
  restore: { step: "ask" | "waiting"; error: string | null } | null;
  openRestore: () => void;
  closeRestore: () => void;
  /** With a fresh approval if the account key differs: through Athion, or `locally` in dev builds. */
  restoreServer: (locally?: boolean) => Promise<void>;
  /** Asks where to save the key file (shown key's `contents`); it is written once the change is done. */
  chooseRecoveryFile: (contents: string) => Promise<void>;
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
  recovery: RecoveryDialog | null;
  link: LinkState | null;

  initialize: () => Promise<void>;
  /** Signing out: forget the account's keys in memory (they stay on this computer). */
  reset: () => void;
  /** Retry after an error: fetch everyone's keys again and start over from the server. */
  retry: () => Promise<void>;
  decryptDM: (dmChannelId: string, otherUserId: string, message: Pick<DMMessage, "id" | "senderId" | "ciphertext" | "mlsEpoch" | "createdAt" | "fromOldApp">) => Promise<string>;
  encryptDM: (dmChannelId: string, otherUserId: string, text: string) => Promise<string>;
  /** DMs were opened: the first time after the update, offer to save a recovery key. */
  dmsOpened: () => void;

  openRecovery: (purpose: RecoveryPurpose) => void;
  closeRecovery: () => void;
  /** Gets the key change's approval: through Athion in the browser, or `locally` in dev builds. */
  approve: (locally?: boolean) => Promise<void>;
  /** Stops waiting for the browser. */
  cancelApproval: () => void;
  confirmRecovery: () => Promise<void>;
  unlock: (input: string) => Promise<UnlockResult>;
  addOlderRecoveryKey: (input: string) => Promise<"ok" | "format" | "mismatch">;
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

  /** The new computer: asks the account's computers where Add a computer is open. */
  startLink: () => Promise<void>;
  /** The old computer: Add a computer, answering one request for the next five minutes. */
  listenForLink: () => void;
  /** The old computer: the code typed from the new one. */
  confirmLink: (code: string) => Promise<void>;
  /** The new computer: the code typed from the old one, which it shows once it took the first. */
  finishLink: (code: string) => Promise<void>;
  cancelLink: () => void;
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
let askWhenStarted = false;
let requester: LinkRequester | null = null;
let responder: LinkResponder | null = null;
let linkTimer: ReturnType<typeof setTimeout> | undefined;

const sendLink = (message: LinkMessage, to?: number) => gateway.send({ type: "dm_link", payload: message, ...(to !== undefined && { to }) });

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : "Something went wrong. Try again.";
}

const APPROVAL_POLL_MS = 2_000;
const APPROVAL_TIMEOUT_MS = 10 * 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Setting up, starting over and removing a computer set or change the account's key: they need a
 * fresh approval.
 */
const changesKey = (purpose: RecoveryPurpose) => purpose.kind !== "replace";

/**
 * The approval through Athion, as signing in: its page opens in the browser, the person approves
 * Flux there, and the server hands over a grant. Null once `still()` is false (cancelled).
 */
async function athionGrant(still: () => boolean, change: api.KeyChange): Promise<string | null> {
  const viaCode = await setupCodeGrant(change, useAuthStore.getState().user?.id);
  if (viaCode) return viaCode;
  const { code } = await api.startReauth(change);
  const loginUrl = athionLoginUrl(code) + choosePasswordFragment(useAuthStore.getState().user?.id);
  if (!still()) return null;
  await openExternal(loginUrl);
  const deadline = Date.now() + APPROVAL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(APPROVAL_POLL_MS);
    if (!still()) return null;
    let result: api.ApprovalStatus;
    try {
      result = await api.reauthenticate(code);
    } catch (e) {
      // Another Athion account approved it; anything else is worth asking again.
      if ((e as { status?: number } | null)?.status === 403) throw e;
      dbg("crypto", "Approval poll failed, retrying", e);
      continue;
    }
    if (result.grant) return result.grant;
    if (result.status === "expired") throw new Error("The approval page expired. Try again.");
  }
  throw new Error("The approval timed out. Try again.");
}

/** Dev builds, against a server with a `test-` secret, as signing in locally. */
async function localGrant(change: api.KeyChange): Promise<string> {
  const { grant } = await api.localReauthenticate(change);
  if (!grant) throw new Error("The server gave no approval");
  return grant;
}

let approvalAttempt = 0;

export const useCryptoStore = create<CryptoState>((set, get) => {
  const sync = () => {
    if (!account) return;
    set((s) => ({
      mode: account!.mode, notices: Object.fromEntries(account!.notices), alert: account!.alert, joined: [...account!.joined],
      joinedWhile: account!.joinedWhile, lostRemoval: account!.lostRemoval, serverBehind: account!.serverBehind,
      keysVersion: s.keysVersion + 1,
    }));
    if (askWhenStarted && account.mode !== "starting") {
      askWhenStarted = false;
      get().dmsOpened();
    }
  };

  /** The account of whoever is signed in, made on first use. */
  const current = (): DMKeyAccount | null => {
    const userId = useAuthStore.getState().user?.id;
    if (!userId) return null;
    if (account?.userId !== userId) account = new DMKeyAccount(userId, realApi, indexedDB, deviceInfo, sync);
    return account;
  };

  const endLink = (link: LinkState | null = null) => {
    clearTimeout(linkTimer);
    requester = null;
    responder = null;
    set({ link });
  };

  const run: Record<RecoveryPurpose["kind"], (a: DMKeyAccount, digits: string, p: RecoveryPurpose, grant?: string) => Promise<void>> = {
    setup: (a, digits, _p, grant) => a.setUp(digits, grant),
    replace: (a, digits) => a.replaceRecoveryKey(digits),
    "start-over": (a, digits, _p, grant) => a.startOver(digits, grant),
    remove: (a, digits, p, grant) => a.removeDevice(p.kind === "remove" ? p.deviceId : "", digits, grant),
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
    recovery: null,
    link: null,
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
    },

    reset: () => {
      account = null;
      askWhenStarted = false;
      endLink();
      set({ mode: "starting", notices: {}, alert: null, joined: [], joinedWhile: null, lostRemoval: null, serverBehind: false, recovery: null, keysVersion: get().keysVersion + 1 });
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
      const a = current();
      if (!a) return;
      if (a.mode === "starting") {
        askWhenStarted = true;
        return;
      }
      if (a.mode === "unset" && a.local && !a.local.askedSetup && !get().recovery) {
        get().openRecovery({ kind: "setup" });
        a.markAskedSetup().catch((e) => dbg("crypto", "Saving the setup prompt failed:", e));
      }
    },

    openRecovery: (purpose) => set({
      recovery: {
        purpose, digits: generateRecoveryKey(), busy: false, error: null,
        approval: changesKey(purpose) ? { step: "ask", error: null } : null,
      },
    }),

    closeRecovery: () => {
      approvalAttempt++;
      set({ recovery: null });
    },

    approve: async (locally = false) => {
      const dialog = get().recovery;
      if (!dialog?.approval || dialog.approval.step === "waiting") return;
      const attempt = ++approvalAttempt;
      const still = () => attempt === approvalAttempt && get().recovery?.digits === dialog.digits;
      const setApproval = (approval: Approval) => {
        const now = get().recovery;
        if (now && still()) set({ recovery: { ...now, approval } });
      };
      setApproval({ step: "waiting" });
      try {
        // The approval names the change: which computer goes (if one does) and the new key's id.
        const a = current();
        if (!a) throw new Error("Not signed in");
        const purpose = dialog.purpose;
        const change: api.KeyChange = purpose.kind === "remove"
          ? { action: "remove", deviceId: purpose.deviceId, keyId: await a.prepareKeyChange() }
          : purpose.kind === "setup"
            ? { action: "setup", keyId: await a.prepareSetup() }
            : { action: "start-over", keyId: await a.prepareKeyChange() };
        const grant = locally ? await localGrant(change) : await athionGrant(still, change);
        if (!grant || !still()) return;
        setApproval({ step: "approved", grant });
        if (get().recovery?.finishWhenApproved) await get().confirmRecovery();
      } catch (e) {
        dbg("crypto", "Approval failed:", e);
        setApproval({ step: "ask", error: errorText(e) });
      }
    },

    cancelApproval: () => {
      approvalAttempt++;
      const dialog = get().recovery;
      if (dialog?.approval?.step === "waiting") set({ recovery: { ...dialog, approval: { step: "ask", error: null } } });
    },

    chooseRecoveryFile: async (contents) => {
      const dialog = get().recovery;
      if (!dialog) return;
      const chosen = await invoke<{ token: string; path: string } | null>("choose_recovery_key_file");
      const now = get().recovery;
      if (chosen && now?.digits === dialog.digits) set({ recovery: { ...now, file: { ...chosen, contents } } });
    },

    confirmRecovery: async () => {
      const a = current();
      const dialog = get().recovery;
      if (!a || !dialog || dialog.busy) return;
      const grant = dialog.approval?.step === "approved" ? dialog.approval.grant : undefined;
      set({ recovery: { ...dialog, busy: true, error: null, finishWhenApproved: false } });
      try {
        await run[dialog.purpose.kind](a, dialog.digits, dialog.purpose, grant);
        // Now the key is the account's: its file is written, where the person chose.
        if (dialog.file) {
          try {
            await invoke("write_recovery_key_file", { token: dialog.file.token, contents: dialog.file.contents });
          } catch (e) {
            dbg("crypto", "Saving the recovery key file failed:", e);
            set({
              recovery: {
                ...dialog, busy: false, done: true, file: null,
                error: "Your new recovery key is in place, but its file couldn't be saved. Copy the key now.",
              },
            });
            sync();
            return;
          }
        }
        set({ recovery: null });
      } catch (e) {
        dbg("crypto", "Recovery key step failed:", e);
        set({
          recovery: e instanceof ApprovalNeeded
            // Approvals last five minutes and work once: ask again, then finish straight away.
            ? { ...dialog, busy: false, finishWhenApproved: true, approval: { step: "ask", error: "That approval ran out. Approve again to finish." } }
            : { ...dialog, busy: false, error: errorText(e) },
        });
      }
      sync();
    },

    unlock: async (input) => {
      const a = current();
      if (!a) return { ok: false, reason: "mismatch" };
      const result = await a.unlock(input);
      sync();
      return result;
    },

    addOlderRecoveryKey: async (input) => {
      const a = current();
      if (!a) return "mismatch";
      const result = await a.addOlderRecoveryKey(input);
      sync();
      return result;
    },

    devices: async () => current()?.devices() ?? [],

    acknowledge: async (userId, keyId, verified = false) => {
      const accepted = (await current()?.acknowledge(userId, keyId, verified)) ?? false;
      sync();
      return accepted;
    },

    safetyCode: async (otherUserId) => current()?.safetyCode(otherUserId) ?? null,

    openRestore: () => set({ restore: { step: "ask", error: null } }),

    closeRestore: () => {
      approvalAttempt++;
      set({ restore: null });
    },

    restoreServer: async (locally = false) => {
      const a = current();
      const dialog = get().restore;
      if (!a || !dialog || dialog.step === "waiting") return;
      const attempt = ++approvalAttempt;
      const still = () => attempt === approvalAttempt && !!get().restore;
      set({ restore: { step: "waiting", error: null } });
      try {
        const change = await a.restoreChange();
        const grant = change ? (locally ? await localGrant(change) : await athionGrant(still, change)) : undefined;
        if ((change && !grant) || !still()) return;
        await a.restoreServer(grant ?? undefined);
        set({ restore: null });
      } catch (e) {
        dbg("crypto", "Putting the keys back failed:", e);
        if (still()) set({ restore: { step: "ask", error: errorText(e) } });
      }
      sync();
    },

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

    startLink: async () => {
      const a = current();
      if (!a) return;
      endLink({ role: "new", step: "waiting", code: null, attempts: 0, error: null });
      const r = new LinkRequester(sendLink, a.userId);
      requester = r;
      await r.start();
      linkTimer = setTimeout(() => {
        if (requester === r) {
          sendLink({ kind: "cancel", requestId: r.requestId });
          endLink({ role: "new", step: "failed", code: null, attempts: 0, error: "No other computer answered. On a computer where you're signed in, open Settings > Privacy and choose Add a computer, then try again." });
        }
      }, LINK_TIMEOUT_MS);
    },

    listenForLink: () => {
      if (current()?.mode !== "ready") return;
      endLink({ role: "old", step: "listening", attempts: 0, confirmCode: null, error: null });
      linkTimer = setTimeout(() => {
        const link = get().link;
        if (link?.role === "old" && link.step === "listening") endLink({ ...link, step: "failed", error: "No new computer asked to link. Try again when it is ready." });
      }, LINK_TIMEOUT_MS);
    },

    confirmLink: async (code) => {
      const a = current();
      const r = responder;
      const link = get().link;
      const payload = a?.backupKeyForLink();
      if (!r || !payload || link?.role !== "old" || link.step !== "code") return;
      set({ link: { ...link, step: "sending", error: null } });
      try {
        // The new computer takes it once the person types this one's code there; done once it says so.
        const confirmCode = await r.confirm(payload, code);
        if (responder === r) set({ link: { ...link, step: "show", confirmCode, error: null } });
      } catch (e) {
        if (!(e instanceof LinkCodeMismatch)) {
          endLink({ ...link, step: "failed", error: errorText(e) });
          return;
        }
        const attempts = link.attempts + 1;
        if (attempts < LINK_CODE_ATTEMPTS) {
          set({ link: { ...link, step: "code", attempts, error: e.message } });
          return;
        }
        sendLink({ kind: "cancel", requestId: r.requestId }, r.requester);
        endLink({ ...link, step: "refused", attempts, error: null });
      }
    },

    finishLink: async (code) => {
      const a = current();
      const r = requester;
      const link = get().link;
      if (!a || !r || link?.role !== "new" || link.step !== "confirm") return;
      set({ link: { ...link, step: "joining", error: null } });
      let confirmed: ConfirmedLink;
      try {
        confirmed = await r.confirm(code);
      } catch (e) {
        if (!(e instanceof LinkConfirmMismatch)) {
          endLink({ ...link, step: "failed", error: errorText(e) });
          return;
        }
        const attempts = link.attempts + 1;
        if (attempts < LINK_CODE_ATTEMPTS) {
          set({ link: { ...link, step: "confirm", attempts, error: e.message } });
          return;
        }
        sendLink({ kind: "cancel", requestId: r.requestId }, r.peer ?? undefined);
        endLink({ ...link, step: "failed", attempts, error: "That code didn't match, so this computer isn't linked. Start again on both computers." });
        return;
      }
      try {
        await a.joinWithBackupKey(confirmed.backupKey, confirmed.version, confirmed);
      } catch (e) {
        sendLink({ kind: "cancel", requestId: r.requestId }, r.peer ?? undefined);
        endLink({ ...link, step: "failed", error: errorText(e) });
        return;
      }
      sendLink({ kind: "done", requestId: r.requestId });
      endLink({ role: "new", step: "done", code: null, attempts: 0, error: null });
      set({ mode: a.mode });
    },

    cancelLink: () => {
      const id = requester?.requestId ?? responder?.requestId;
      if (id) sendLink({ kind: "cancel", requestId: id }, responder?.requester ?? requester?.peer ?? undefined);
      endLink();
    },
  };
});

/**
 * Linking messages from the account's other connections (docs/E2EE.md, "Linking a computer"),
 * checked for shape first: they come through the server. A request is answered only while Add a
 * computer is open here.
 */
async function onLink(from: number, raw: unknown) {
  const store = useCryptoStore;
  const a = account;
  const message = parseLinkMessage(raw);
  if (!a || !message) return;
  const link = store.getState().link;
  try {
    if (message.kind === "request") {
      if (a.mode !== "ready" || link?.role !== "old" || link.step !== "listening") return;
      const r = new LinkResponder(sendLink, a.userId, from, message);
      responder = r;
      store.setState({ link: { ...link, step: "connecting" } });
      await r.accept();
      clearTimeout(linkTimer);
      linkTimer = setTimeout(() => responder === r && store.getState().cancelLink(), LINK_TIMEOUT_MS);
    } else if (message.kind === "accept" && requester?.requestId === message.requestId) {
      const code = await requester.accepted(from, message.publicKey);
      if (code) store.setState({ link: { role: "new", step: "code", code, attempts: 0, error: null } });
    } else if (message.kind === "reveal" && responder?.requestId === message.requestId && link?.role === "old") {
      try {
        await responder.revealed(from, message.publicKey);
        store.setState({ link: { ...link, step: "code" } });
      } catch (e) {
        if (!(e instanceof LinkCommitmentMismatch)) throw e;
        sendLink({ kind: "cancel", requestId: message.requestId }, from);
        clearTimeout(linkTimer);
        responder = null;
        store.setState({ link: { ...link, step: "refused", error: null } });
      }
    } else if (message.kind === "payload" && requester?.requestId === message.requestId && link?.role === "new" && link.step === "code") {
      // Held until the person types, here, the code the other computer now shows (finishLink).
      await requester.received(from, message.sealed);
      store.setState({ link: { ...link, step: "confirm", attempts: 0, error: null } });
    } else if (message.kind === "done" && responder?.requestId === message.requestId && link?.role === "old") {
      clearTimeout(linkTimer);
      responder = null;
      store.setState({ link: link.step === "show" || link.step === "sending" ? { ...link, step: "done" } : null });
    } else if (message.kind === "cancel" && requester?.requestId === message.requestId && requester.peer === from) {
      // The other computer's person chose Not mine, or the codes didn't check out there.
      clearTimeout(linkTimer);
      requester = null;
      store.setState({ link: { role: "new", step: "failed", code: null, attempts: 0, error: "Your other computer didn't link this one. Try again, and check the codes match." } });
    } else if (message.kind === "cancel" && responder?.requestId === message.requestId && responder.requester === from && link?.role === "old" && link.step === "show") {
      // The code shown here didn't check out on the new computer, or it gave up.
      clearTimeout(linkTimer);
      responder = null;
      store.setState({ link: { ...link, step: "failed", error: "Your new computer wasn't linked. If you still want to link it, start again on both computers." } });
    } else if ((message.kind === "done" || message.kind === "cancel") && responder?.requestId === message.requestId) {
      // Another computer answered first, or the new one gave up.
      clearTimeout(linkTimer);
      responder = null;
      store.setState({ link: null });
    }
  } catch (e) {
    dbg("crypto", "Linking failed:", e);
    clearTimeout(linkTimer);
    requester = null;
    responder = null;
    const failed = "Linking didn't finish. Try again.";
    store.setState({ link: link?.role === "old" ? { ...link, step: "failed", error: failed } : { role: "new", step: "failed", code: null, attempts: 0, error: failed } });
  }
}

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
    case "dm_link":
      void onLink(event.from, event.payload);
      return;
  }
});

// Signing out forgets the keys in memory; another account signing in gets its own ring.
useAuthStore.subscribe((state, prev) => {
  if (prev.user && state.user?.id !== prev.user.id) useCryptoStore.getState().reset();
});
