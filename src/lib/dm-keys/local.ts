// What each computer keeps of an account's DM keys, in IndexedDB `flux-dm-keys`, one record per
// user id: the ring as last opened here, the backup key, this computer's device key and its
// own key from before the account was set up. The 0.6 apps' `flux-crypto` database (one key
// per install, whoever signs in) is only ever read: 0.6 can still open it.
import type { ContactKey, Ring, StoredKey } from "./ring.js";
import { exportPair, generateEcdhPair, randomBytes, toBase64Url, type KeyPairJwk } from "./primitives.js";

const DB_NAME = "flux-dm-keys";
const ACCOUNTS = "accounts";
const META = "meta";
const LEGACY_CLAIM = "legacy-claimed-by";

export interface LocalAccount {
  userId: string;
  /** This computer's id in the account's ring. */
  deviceId: string;
  /** Receives the backup key when it changes (ring.ts sealForDevice). */
  deviceKey: KeyPairJwk;
  /** This computer's key for the account from before it was set up: the 0.6 identity, or a new one. */
  installKey: StoredKey | null;
  /** The ring as last opened or written here, also kept while this computer can't open the latest. */
  ring: Ring | null;
  /** base64 of the backup key that opens `version`. */
  backupKey: string | null;
  /** The newest backup version seen here; an older one offered later is not taken. */
  version: number;
  /** Keys seen for other people before the account had a ring. */
  contacts: Record<string, ContactKey>;
  /** Conversation keys others re-shared while this computer had no ring, by DM channel id. */
  conversationKeys: Record<string, string[]>;
  /** "Save your recovery key" was offered here. */
  askedSetup: boolean;
}

function settle<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb(idb: IDBFactory): Promise<IDBDatabase> {
  const req = idb.open(DB_NAME, 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore(ACCOUNTS);
    req.result.createObjectStore(META);
  };
  return settle(req);
}

async function transact<T>(idb: IDBFactory, store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => () => T): Promise<T> {
  const db = await openDb(idb);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const result = run(tx.objectStore(store));
      tx.oncomplete = () => resolve(result());
      tx.onerror = () => reject(tx.error ?? new Error(`${store}: transaction failed`));
      tx.onabort = () => reject(tx.error ?? new Error(`${store}: transaction aborted`));
    });
  } finally {
    db.close();
  }
}

export async function newDevice(): Promise<Pick<LocalAccount, "deviceId" | "deviceKey">> {
  return { deviceId: toBase64Url(randomBytes(12)), deviceKey: await exportPair(await generateEcdhPair()) };
}

/** The account's record on this computer, made on first use. */
export async function loadAccount(idb: IDBFactory, userId: string): Promise<LocalAccount> {
  const stored = await transact(idb, ACCOUNTS, "readonly", (s) => {
    const req = s.get(userId);
    return () => req.result as LocalAccount | undefined;
  });
  if (stored) return stored;
  const fresh: LocalAccount = {
    userId, ...(await newDevice()), installKey: null, ring: null, backupKey: null, version: 0, contacts: {}, conversationKeys: {},
    askedSetup: false,
  };
  // Two windows starting at once keep whichever was written first.
  return transact(idb, ACCOUNTS, "readwrite", (s) => {
    let kept = fresh;
    const req = s.get(userId);
    req.onsuccess = () => {
      if (req.result) kept = req.result as LocalAccount;
      else s.put(fresh, userId);
    };
    return () => kept;
  });
}

export async function saveAccount(idb: IDBFactory, account: LocalAccount): Promise<void> {
  await transact(idb, ACCOUNTS, "readwrite", (s) => {
    s.put(account, account.userId);
    return () => undefined;
  });
}

/**
 * Marks the 0.6 identity on this computer as this user's, unless another account signed in
 * here took it first: it was one key for whoever used the install, and only one account may
 * carry it into a ring.
 */
export async function claimLegacyIdentity(idb: IDBFactory, userId: string): Promise<boolean> {
  return transact(idb, META, "readwrite", (s) => {
    let mine = false;
    const req = s.get(LEGACY_CLAIM);
    req.onsuccess = () => {
      mine = req.result === undefined || req.result === userId;
      if (req.result === undefined) s.put(userId, LEGACY_CLAIM);
    };
    return () => mine;
  });
}

async function legacyStore<T>(idb: IDBFactory, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const req = idb.open("flux-crypto", 1);
  // As 0.6 creates it, so 0.6 still opens it after this.
  req.onupgradeneeded = () => req.result.createObjectStore("keys");
  const db = await settle(req);
  try {
    return await settle(run(db.transaction("keys", mode).objectStore("keys")));
  } finally {
    db.close();
  }
}

/** The 0.6 identity (`flux-crypto` v1, store `keys`, record `identity`), if this install has one. */
export async function readLegacyIdentity(idb: IDBFactory): Promise<KeyPairJwk | null> {
  const pair = (await legacyStore(idb, "readonly", (s) => s.get("identity"))) as Partial<KeyPairJwk> | undefined;
  return pair?.publicKey && pair.privateKey ? { publicKey: pair.publicKey, privateKey: pair.privateKey } : null;
}

/** Against a server from before key backups, the install's key is made where 0.6 keeps it. */
export async function writeLegacyIdentity(idb: IDBFactory, pair: KeyPairJwk): Promise<void> {
  await legacyStore(idb, "readwrite", (s) => s.put({ publicKey: pair.publicKey, privateKey: pair.privateKey }, "identity"));
}
