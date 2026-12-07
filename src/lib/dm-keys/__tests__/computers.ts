// Computers for tests that run several against one server: each has its own IndexedDB (as
// clearing the app's data, or a second computer, would), and runs either this app's DM keys or
// the 0.6.1 app's.
import { IDBFactory } from "fake-indexeddb";
import { decrypt, deriveDMKey, encrypt, messageHeader } from "@/lib/crypto.js";
import type { DMMessage } from "@/types/shared.js";
import { DMKeyAccount, type DMKeysApi } from "../account.js";
import { LinkRequester, LinkResponder, type ConfirmedLink, type LinkMessage, type LinkPayload } from "../link.js";
import type { FakeServer } from "./fake-server.js";

/** A computer running this version of the app. */
export class Computer {
  idb = new IDBFactory();
  account!: DMKeyAccount;
  /** This computer's session with the server, from signing in. */
  api!: DMKeysApi;
  private disconnect: (() => void) | null = null;

  constructor(readonly server: FakeServer, readonly name: string) {}

  /** Signs in and opens the gateway: the keys start, and the server's events reach them. */
  async signIn(userId: string): Promise<DMKeyAccount> {
    this.disconnect?.();
    this.api = this.server.apiFor(userId);
    this.account = new DMKeyAccount(userId, this.api, this.idb, async () => ({
      name: this.name, platform: "macOS", fingerprint: null,
    }));
    this.goOnline();
    await this.account.start();
    await this.server.settle();
    return this.account;
  }

  /** The gateway connection is up: the server's events reach the keys. */
  goOnline() {
    const account = this.account;
    this.disconnect?.();
    this.disconnect = this.server.connect(account.userId, (event) => {
      if (event.type === "dm_key_backup_changed") return account.backupChanged(event.version);
      if (event.type === "dm_key_changed") return account.theirKeyChanged(event.userId);
    });
  }

  /** The gateway connection drops: events no longer arrive. */
  goOffline() {
    this.disconnect?.();
    this.disconnect = null;
  }

  /** The app's data is cleared: a fresh IndexedDB, signed out. */
  clearData() {
    this.disconnect?.();
    this.disconnect = null;
    this.idb = new IDBFactory();
  }

  read(message: DMMessage, otherUserId: string): Promise<string> {
    return this.account.decrypt(message.dmChannelId, otherUserId, message);
  }

  async send(dmChannelId: string, otherUserId: string, text: string): Promise<DMMessage> {
    const sealed = await this.account.encrypt(dmChannelId, otherUserId, text);
    return this.server.sendDm(this.account.userId, dmChannelId, sealed, 1, false, messageHeader(sealed)?.id);
  }
}

/**
 * A link between two computers of `userId` through a relay that passes messages along
 * unchanged: the person types the new computer's code on the old one, which then sends
 * `payload` and shows its own code, and the person types that on the new one.
 */
export async function confirmedLink(userId: string, payload: LinkPayload): Promise<{ link: ConfirmedLink; newCode: string; oldCode: string }> {
  const inbox: { from: number; message: LinkMessage; to?: number }[] = [];
  const requester = new LinkRequester((message, to) => inbox.push({ from: 1, message, to }), userId);
  await requester.start();
  const request = inbox.shift()!.message as Extract<LinkMessage, { kind: "request" }>;
  const responder = new LinkResponder((message, to) => inbox.push({ from: 2, message, to }), userId, 1, request);
  await responder.accept();
  const accept = inbox.shift()!.message as Extract<LinkMessage, { kind: "accept" }>;
  const newCode = (await requester.accepted(2, accept.publicKey))!;
  const reveal = inbox.shift()!.message as Extract<LinkMessage, { kind: "reveal" }>;
  await responder.revealed(1, reveal.publicKey);
  const oldCode = await responder.confirm(payload, newCode);
  const sent = inbox.shift()!.message as Extract<LinkMessage, { kind: "payload" }>;
  await requester.received(2, sent.sealed);
  return { link: await requester.confirm(oldCode), newCode, oldCode };
}

/** Links `fresh` from `linked`, the person typing each computer's code on the other. */
export async function link(fresh: Computer, linked: Computer): Promise<{ newCode: string | null }> {
  const { link: confirmed, newCode } = await confirmedLink(fresh.account.userId, linked.account.backupKeyForLink()!);
  await fresh.account.joinWithBackupKey(confirmed.backupKey, confirmed.version, confirmed);
  await fresh.server.settle();
  return { newCode };
}

// ---- The 0.6.1 app (its src/lib/crypto.ts and src/stores/crypto.ts, as released) ----

const ECDH = { name: "ECDH", namedCurve: "P-256" };

function settle<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withKeyStore<T>(idb: IDBFactory, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const open = idb.open("flux-crypto", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("keys");
  const db = await settle(open);
  try {
    return await settle(run(db.transaction("keys", mode).objectStore("keys")));
  } finally {
    db.close();
  }
}

/** A computer still on 0.6.1: one key per install, uploaded at every start, one derived key per DM kept until the app restarts. */
export class App06 {
  private keyPair: CryptoKeyPair | null = null;
  private dmKeys = new Map<string, CryptoKey>();

  constructor(readonly server: FakeServer, readonly idb: IDBFactory, readonly userId: string) {}

  /** The app starting (initialize() on its first gateway connection). */
  async start(): Promise<void> {
    this.dmKeys.clear();
    const stored = await withKeyStore<{ publicKey: JsonWebKey; privateKey: JsonWebKey } | undefined>(this.idb, "readonly", (s) => s.get("identity"));
    if (stored) {
      this.keyPair = {
        publicKey: await crypto.subtle.importKey("jwk", stored.publicKey, ECDH, true, []),
        privateKey: await crypto.subtle.importKey("jwk", stored.privateKey, ECDH, true, ["deriveKey", "deriveBits"]),
      };
    } else {
      this.keyPair = await crypto.subtle.generateKey(ECDH, true, ["deriveKey", "deriveBits"]);
      const identity = {
        publicKey: await crypto.subtle.exportKey("jwk", this.keyPair.publicKey),
        privateKey: await crypto.subtle.exportKey("jwk", this.keyPair.privateKey),
      };
      await withKeyStore(this.idb, "readwrite", (s) => s.put(identity, "identity"));
    }
    const exported = btoa(JSON.stringify(await crypto.subtle.exportKey("jwk", this.keyPair.publicKey)));
    await this.server.apiFor(this.userId).setPublicKey(exported).catch(() => {});
    await this.server.settle();
  }

  private async dmKey(dmChannelId: string, otherUserId: string): Promise<CryptoKey | null> {
    const cached = this.dmKeys.get(dmChannelId);
    if (cached) return cached;
    const { publicKey } = await this.server.apiFor(this.userId).getPublicKey(otherUserId);
    if (!publicKey || !this.keyPair) return null;
    const theirs = await crypto.subtle.importKey("jwk", JSON.parse(atob(publicKey)), ECDH, true, []);
    const key = await deriveDMKey(this.keyPair.privateKey, theirs, dmChannelId);
    this.dmKeys.set(dmChannelId, key);
    return key;
  }

  async read(message: DMMessage, otherUserId: string): Promise<string> {
    const key = await this.dmKey(message.dmChannelId, otherUserId);
    if (!key) return "[encrypted message - key unavailable]";
    try {
      return await decrypt(message.ciphertext, key);
    } catch {
      return "[encrypted message - decryption failed]";
    }
  }

  /** Sends; the server stores it unless the account set up (then it drops it, and this throws). */
  async send(dmChannelId: string, otherUserId: string, text: string): Promise<DMMessage> {
    const sent = await this.trySend(dmChannelId, otherUserId, text);
    if (!sent) throw new Error("The server dropped it: the account set up, and a 0.6 app isn't one of its computers");
    return sent;
  }

  /** Sends: what the server stored, or null if it dropped it (the account set up). */
  async trySend(dmChannelId: string, otherUserId: string, text: string): Promise<DMMessage | null> {
    const key = await this.dmKey(dmChannelId, otherUserId);
    return this.server.sendDm(this.userId, dmChannelId, await encrypt(text, key!), 1, true);
  }
}
