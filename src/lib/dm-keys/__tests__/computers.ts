// Computers for tests that run several against one server: each has its own IndexedDB (as
// clearing the app's data, or a second computer, would), and runs either this app's DM keys or
// the 0.6.1 app's.
import { IDBFactory } from "fake-indexeddb";
import { decrypt, deriveDMKey, encrypt, messageHeader } from "@/lib/crypto.js";
import type { DMMessage } from "@/types/shared.js";
import { DMKeyAccount, type DMKeysApi } from "../account.js";
import { newVaultKey } from "@/lib/password/vault.js";
import { fromBase64, randomBytes } from "../primitives.js";
import type { Ring } from "../ring.js";
import { sealBackupKey } from "../vault-key.js";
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

  /**
   * Waits until the keys' queued work is done (a write started in the background, as for a key of
   * someone's just learned, which server.settle() can miss under load: it runs between the calls it
   * waits for), and then the server's events. Before counting versions a step mustn't add.
   */
  async idle(): Promise<void> {
    await (this.account as unknown as { serial<T>(run: () => Promise<T>): Promise<T> }).serial(async () => {});
    await this.server.settle();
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

  /** Sends to `otherUserId` in `dmChannelId`: a note, to yourself (the server may refuse it: this throws). */
  async send(dmChannelId: string, otherUserId: string, text: string): Promise<DMMessage> {
    const sealed = await this.account.encrypt(dmChannelId, otherUserId, text);
    if (otherUserId === this.account.userId) return this.server.sendNote(this.account.userId, dmChannelId, sealed, messageHeader(sealed)?.id);
    return this.server.sendDm(this.account.userId, dmChannelId, sealed, 1, false, messageHeader(sealed)?.id);
  }
}

/**
 * `fresh` joins the account with the backup key `holder` holds, as a modified app handed that key
 * could: a stolen computer adding one of the thief's, which then writes itself in. (The app hands
 * no one the backup key: a new computer comes in with the password, DMKeyAccount.unlock.)
 */
export async function joinWithBackupKey(fresh: Computer, holder: Computer): Promise<void> {
  const backupKey = fromBase64(holder.account.local!.backupKey!);
  type Inside = {
    serial<T>(run: () => Promise<T>): Promise<T>;
    openWith(backup: unknown, key: Uint8Array): Promise<unknown>;
    catchUp(latest: unknown, from: unknown, member: boolean, opened: unknown): Promise<{ state: string }>;
    joinFrom(caught: unknown): Promise<void>;
  };
  const inside = fresh.account as unknown as Inside;
  await inside.serial(async () => {
    const latest = (await fresh.api.getKeyBackup()).backup!;
    const ring = await inside.openWith(latest, backupKey);
    if (!ring) throw new Error("That key doesn't open the account's backup");
    const caught = await inside.catchUp(latest, { ring, backupKey, sealedKey: latest.sealedKey, version: latest.version, data: latest.data }, false, latest);
    if (caught.state === "excluded" || caught.state === "gap") throw new Error("The account's keys changed meanwhile");
    await inside.joinFrom(caught);
  });
  await fresh.server.settle();
}

/**
 * An honest write of `c`'s keys under a new backup key, sealed with a new vault key, the account
 * key kept, through the account's own write path and every check it makes first (a server gone
 * back, versions it can't check, a removal lost). Until review 9, anchor() wrote this for any vault
 * key that didn't open the latest version; now it writes it only to move an account off a 0.7
 * recovery key (the app makes a new account key instead: rotateKey). Tests of the write path's
 * own checks use it as the ordinary write it is. True once written.
 */
export async function rewrite(c: Computer): Promise<true> {
  type Inside = {
    serial<T>(run: () => Promise<T>): Promise<T>;
    write(build: (base: { ring: Ring }) => Promise<{ ring: Ring; backupKey: Uint8Array; sealedKey: string }>): Promise<void>;
    mergeLocal(base: Ring): Promise<Ring>;
  };
  const inside = c.account as unknown as Inside;
  const backupKey = randomBytes(32);
  const sealedKey = await sealBackupKey(backupKey, newVaultKey(), c.account.userId);
  await inside.serial(() => inside.write(async (base) => ({ ring: await inside.mergeLocal(base.ring), backupKey, sealedKey })));
  return true;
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
