// One desktop computer signed in to one account, for the DM interop harness (harness.mjs, which
// runs each peer as its own Node process, so their globals don't mix). It runs the desktop's own
// code, bundled with esbuild (bundle.mjs): src/stores/auth.ts signs in with the password
// (passwordSignIn: prelogin, Argon2id in hash-wasm, POST /api/auth/password/login) or with a code
// (redeemCode: POST /api/auth/code/join or reset), src/lib/ws.ts
// is the gateway (on Node's WebSocket), and src/stores/crypto.ts and src/stores/password.ts are the
// DM keys' flows (initialize, finishKeys, changeKeys, putVault, withGrant, rejoin, enterPassword,
// changePassword) over src/lib/dm-keys/account.ts on fake-indexeddb and Node's WebCrypto. What a
// browser or Tauri gives is stubbed: peer-globals.ts (IndexedDB, localStorage, window, the call
// identity's WASM) and tauri-stub.ts (the computer's name).
//
// What the desktop's UI layer does around those stores is done here as it does it, each with the
// lines it follows:
// - src/stores/chat/events.ts: on every gateway connection, useCryptoStore.initialize().
// - src/stores/dm/events.ts: dm_message is decrypted with decryptDM as it arrives; dm_key_share
//   has the conversation's shares taken in (receiveShares). (dm_key_changed and
//   dm_key_backup_changed are src/stores/crypto.ts's own handlers.)
// - src/stores/dm/store.ts sendDM: encryptDM, then `send_dm {dmChannelId, ciphertext, mlsEpoch: 1,
//   id}` with the id the v2 header names; an `error` naming that id is the server refusing it.
//   The peer then waits until the server has stored it (it is in the conversation's history), so
//   a send answered is a send stored. It doesn't join the conversation (join_dm, which the desktop
//   sends for the one it shows): the server then gives a DM to every connection of the
//   recipient's, so the phone of an account hears it whatever its desktop peer is doing.
//
// The harness talks to it over the IPC channel: {id, op, args} in, {id, ok, value | error} out.
import "./peer-globals.ts";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { deriveDMKey, encryptV2, messageHeader, newMessageId } from "@/lib/crypto.js";
import { generateEcdhPair, exportPair, keyId, parseWireKey, importPublic } from "@/lib/dm-keys/primitives.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import type { DMChannel, DMMessage } from "@/types/shared.js";

const name = process.env.PEER_NAME ?? "peer";
const log = (...parts: unknown[]) => console.log(new Date().toISOString().slice(11, 23), `[${name}]`, ...parts);

const channels = new Map<string, DMChannel>();
/** Messages the gateway delivered, as decrypted on arrival. */
const delivered: { id: string; dmChannelId: string; senderId: string; text: string }[] = [];
/** Sends the server refused: the `error` naming each one's id. */
const refused = new Map<string, string>();
let started: (() => void) | null = null;

async function loadChannels() {
  for (const dm of await api.getDMChannels()) channels.set(dm.id, dm);
}

// src/stores/chat/events.ts: every connection starts the DM keys (src/stores/dm/events.ts: and
// loads the conversations).
gateway.onConnect(() => {
  void useCryptoStore
    .getState()
    .initialize()
    .catch((e) => log("Crypto init failed:", e))
    .finally(() => {
      started?.();
      started = null;
    });
  loadChannels().catch((e) => log("loading DMs failed:", e));
});

// src/stores/dm/events.ts.
gateway.on((event) => {
  if (event.type === "dm_message") void receive(event.message);
  if (event.type === "error" && event.nonce) refused.set(event.nonce, event.message);
  if (event.type === "dm_key_share") {
    void (async () => {
      if (!channels.has(event.dmChannelId)) await loadChannels();
      const dm = channels.get(event.dmChannelId);
      if (dm) await useCryptoStore.getState().receiveShares(dm.id, dm.otherUser.id);
    })().catch((e) => log("taking in shares failed:", e));
  }
});

async function receive(message: DMMessage) {
  if (!channels.has(message.dmChannelId)) await loadChannels().catch(() => {});
  const dm = channels.get(message.dmChannelId);
  const text = dm ? await useCryptoStore.getState().decryptDM(dm.id, dm.otherUser.id, message) : "[no such conversation]";
  delivered.push({ id: message.id, dmChannelId: message.dmChannelId, senderId: message.senderId, text });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, sleep(ms).then(() => Promise.reject(new Error(`${what} took over ${ms / 1000} s`)))]);
}

/** Connects the gateway and waits until the DM keys started on it (initialize, finishing them with a password sign-in's keys). */
async function connect() {
  const done = new Promise<void>((resolve) => (started = resolve));
  gateway.connect();
  await withTimeout(done, 90_000, "starting the DM keys");
}

function who() {
  const user = useAuthStore.getState().user;
  return { userId: user?.id ?? null, username: user?.username ?? null, email: user?.email ?? null, mode: useCryptoStore.getState().mode };
}

/** A stored message of the conversation: the one with `id`, or (a v1 message, which names none) with that ciphertext. */
async function stored(dmChannelId: string, id: string | undefined, ciphertext: string): Promise<DMMessage | null> {
  const page = await api.getDMMessages(dmChannelId);
  return page.items.find((m) => (id ? m.id === id : m.ciphertext === ciphertext)) ?? null;
}

/** src/stores/dm/store.ts sendDM's send, then waits for the server to store it or refuse it. */
async function deliver(dmChannelId: string, ciphertext: string): Promise<{ id: string }> {
  const id = messageHeader(ciphertext)?.id;
  if (!gateway.send({ type: "send_dm", dmChannelId, ciphertext, mlsEpoch: 1, ...(id && { id }) })) throw new Error("The gateway isn't open");
  for (let i = 0; i < 100; i++) {
    if (id && refused.has(id)) throw Object.assign(new Error(refused.get(id)), { kind: "Refused" });
    const found = await stored(dmChannelId, id, ciphertext);
    if (found) return { id: found.id };
    await sleep(100);
  }
  throw new Error("The server didn't store it in 10 s");
}

const ops: Record<string, (args: any) => Promise<unknown>> = {
  /** The desktop's sign-in page with the password, then the app's start (MainLayout: the gateway). */
  async signIn({ login, password }: { login: string; password: string }) {
    gateway.disconnect();
    if (!(await useAuthStore.getState().passwordSignIn(login, password))) {
      throw new Error(useAuthStore.getState().error ?? "The sign-in failed");
    }
    await connect();
    return who();
  },

  /**
   * The sign-in page's "I have a code": looks it up, which must say `purpose`, then uses it with a
   * username (an invite's) and password, and starts as signing in does.
   */
  async useCode({ code, purpose, username, password }: { code: string; purpose: api.CodePurpose; username: string; password: string }) {
    gateway.disconnect();
    const auth = useAuthStore.getState();
    const found = await auth.checkCode(code);
    if (JSON.stringify(found) !== JSON.stringify(purpose)) throw new Error(`the code is for ${JSON.stringify(found)}, not ${JSON.stringify(purpose)}`);
    if (!(await auth.redeemCode(code, purpose, username, password))) {
      throw new Error(useAuthStore.getState().error ?? "The code wasn't taken");
    }
    await connect();
    return { ...who(), epoch: (await api.passwordVaultStatus()).epoch };
  },

  /** The connection drops and comes back: everything a reconnect does (the vault's epoch checked). */
  async reconnect() {
    gateway.disconnect();
    await connect();
    return who();
  },

  /** POST /api/dms: the DM with that person, made once; with one's own id, the notes. */
  async openDM({ userId }: { userId: string }) {
    const dm = await api.createDM(userId);
    channels.set(dm.id, dm);
    return dm;
  },

  async send({ dmChannelId, otherUserId, text }: { dmChannelId: string; otherUserId: string; text: string }) {
    const crypto = useCryptoStore.getState();
    if (crypto.mode === "starting") throw new Error("Encryption keys not available. Try reinitializing encryption.");
    let ciphertext: string;
    try {
      ciphertext = await crypto.encryptDM(dmChannelId, otherUserId, text);
    } catch (e) {
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { kind: e instanceof Error ? e.constructor.name : "Error" });
    }
    return deliver(dmChannelId, ciphertext);
  },

  /** The conversation's whole history, fetched again, each message decrypted as the desktop shows it. */
  async messages({ dmChannelId, otherUserId }: { dmChannelId: string; otherUserId: string }) {
    const all: DMMessage[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await api.getDMMessages(dmChannelId, cursor);
      all.unshift(...page.items);
      if (!page.hasMore || !page.cursor) break;
      cursor = page.cursor;
    }
    const decrypt = useCryptoStore.getState().decryptDM;
    const out = [];
    for (const m of all) out.push({ id: m.id, senderId: m.senderId, createdAt: m.createdAt, text: await decrypt(dmChannelId, otherUserId, m) });
    return out;
  },

  async delivered() {
    return delivered;
  },

  async changePassword({ current, next }: { current: string; next: string }) {
    return useCryptoStore.getState().changePassword(current, next);
  },

  async enterPassword({ password }: { password: string }) {
    return useCryptoStore.getState().enterPassword(password);
  },

  /** The account's computers as Settings, Privacy lists them. */
  async devices() {
    return (await useCryptoStore.getState().devices()).map(({ id, name, platform, addedAt, lastSeen, current }) => ({ id, name, platform, addedAt, lastSeen, current }));
  },

  async safetyCode({ userId }: { userId: string }) {
    return useCryptoStore.getState().safetyCodeFor(userId);
  },

  /**
   * Accepts their key: `keyId`, else the one the key-change notice shows, else (codes compared)
   * the one the safety code is for.
   */
  async accept({ userId, keyId, verified }: { userId: string; keyId?: string; verified?: boolean }) {
    const crypto = useCryptoStore.getState();
    const id = keyId ?? crypto.notices[userId]?.contact.keyId ?? (verified ? (await crypto.safetyCodeFor(userId))?.keyId : undefined);
    if (!id) throw new Error("There's no key of theirs to accept: no notice waits, and no code was compared");
    return { accepted: await crypto.acknowledge(userId, id, !!verified), keyId: id };
  },

  async state() {
    const s = useCryptoStore.getState();
    const session = await api.getSession().catch(() => null);
    return {
      ...who(),
      mode: s.mode, notices: s.notices, alert: s.alert, joined: s.joined, passwordChanged: s.passwordChanged, stuck: s.stuck, serverBehind: s.serverBehind,
      signedIn: !!useAuthStore.getState().user, sessionValid: !!session, gateway: gateway.getStatus(),
    };
  },

  /**
   * A message no key of the conversation opens as genuine: v2 from this session, to `otherUserId`'s
   * current key, sealed with a fresh key pair that isn't this account's, its header naming it.
   */
  async forgeWrongKey({ dmChannelId, otherUserId, text }: { dmChannelId: string; otherUserId: string; text: string }) {
    const me = useAuthStore.getState().user?.id;
    if (!me) throw new Error("Not signed in");
    const { current } = await api.getPublicKeys(otherUserId);
    const theirs = current ? parseWireKey(current) : null;
    if (!theirs) throw new Error("They have no key");
    const fresh = await generateEcdhPair();
    const key = await deriveDMKey(fresh.privateKey, await importPublic(theirs), dmChannelId);
    const header = { id: newMessageId(), from: await keyId((await exportPair(fresh)).publicKey), to: await keyId(theirs), setUp: true };
    return deliver(dmChannelId, await encryptV2(text, key, { dmChannelId, senderId: me }, header));
  },
};

process.on("message", async (request: { id: number; op: string; args?: unknown }) => {
  const op = ops[request.op];
  try {
    if (!op) throw new Error(`no such op ${request.op}`);
    process.send!({ id: request.id, ok: true, value: (await op(request.args ?? {})) ?? null });
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    log(`${request.op} failed:`, error.message);
    process.send!({ id: request.id, ok: false, error: error.message, kind: (error as { kind?: string }).kind ?? error.constructor.name });
  }
});
// The harness gone: so is this computer.
process.on("disconnect", () => process.exit(0));
log("ready");
process.send!({ ready: true });
