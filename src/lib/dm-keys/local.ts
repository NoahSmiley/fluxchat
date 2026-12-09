// What each computer keeps of an account's DM keys, in IndexedDB `flux-dm-keys`, one record per
// user id: the ring as last opened here, the backup key, this computer's device keys and its
// own key from before the account was set up. The device keys' private halves are CryptoKeys
// that can't be exported. The 0.6 apps' `flux-crypto` database (one key per install, whoever
// signs in) is only ever read: 0.6 can still open it.
import type { ContactKey, Ring, StoredKey } from "./ring.js";
import {
  generateDeviceKey, generateSigningKey, importDevicePrivate, randomBytes, toBase64Url, type DeviceKeyPair, type KeyPairJwk,
} from "./primitives.js";

const DB_NAME = "flux-dm-keys";
const ACCOUNTS = "accounts";
const META = "meta";
const LEGACY_CLAIM = "legacy-claimed-by";

export interface LocalAccount {
  userId: string;
  /** This computer's id in the account's ring. */
  deviceId: string;
  /** Receives the backup key when it changes (ring.ts sealForDevice). */
  deviceKey: DeviceKeyPair;
  /** Signs the backup versions this computer writes (versions.ts). */
  signingKey: DeviceKeyPair;
  /** This computer's key for the account from before it was set up: the 0.6 identity, or a new one. */
  installKey: StoredKey | null;
  /**
   * The install's 0.6 key, when another account signed in here carried it into its ring first
   * (0.6 had one key per install): this account reads its 0.6 messages with it, here only.
   */
  legacyKey: StoredKey | null;
  /** The ring of the newest version trusted here, kept while this computer can't open the latest. */
  ring: Ring | null;
  /** base64 of the backup key that opens `version`. */
  backupKey: string | null;
  /** The backup key as the recovery key seals it, in `version`. */
  sealedKey: string | null;
  /** The newest backup version trusted here; an older one offered later is not taken. */
  version: number;
  /**
   * SHA-256 (base64) of that version's data as the server held it: another version under the same
   * number (written after a restore) is told apart by it (account.ts sameVersion).
   */
  versionData?: string;
  /**
   * When the server took that version, by its clock: a version dated before it doesn't follow it,
   * whatever its number (a restore, and the version under this number gone; account.ts catchUp).
   */
  versionAt?: string;
  /** Keys seen for other people that no version holds yet (they go into the next one). */
  contacts: Record<string, ContactKey>;
  /** Conversation keys others re-shared that no version holds yet, by DM channel id. */
  conversationKeys: Record<string, string[]>;
  /**
   * Every computer of the account as this computer first saw it, by id: a version can't change
   * their keys here (account.ts checkDevices). Kept on this computer only, not in the ring.
   */
  knownDevices?: Record<string, KnownDevice>;
  /**
   * Per person, the ids of their keys this computer took for them itself: the ones it had when it
   * first met them (from the server, or from the backup on its first look at the account), the
   * ones it has seen since, and the ones the person accepted here. Only these, with the key
   * accepted for them, open messages as theirs here; keys another computer lists for them don't
   * (account.ts checkRing). Kept on this computer only, not in the ring.
   */
  contactKeys?: Record<string, string[]>;
  /**
   * Every computer this computer has seen removed from the account, by id. It only grows: no
   * version brings one back here, nor drops its removal (account.ts screen, checkRing). Kept on
   * this computer only, not in the ring.
   */
  removedDevices?: string[];
  /**
   * This account's keys that stopped being its current key (a removal, starting over), by id, with
   * the server's time of the version that replaced each: a message sealed with one and dated after
   * that isn't shown (account.ts decrypt). Kept on this computer only.
   */
  replacedKeys?: Record<string, string>;
  /**
   * This account's keys a computer this one removed holds, by id, with that computer: a version
   * sealed for it again (its removal lost by a restore) had the key. Never sent with nor put back;
   * removing that computer again replaces it (account.ts noteLostRemoval). Kept on this computer only.
   */
  exposedKeys?: Record<string, { id: string; name: string }>;
  /**
   * The backup keys this computer held before `backupKey` (base64), newest last, at most 8: a
   * server restored from before a new recovery key wants the older one's write key, which Put
   * mine back shows (account.ts restoreServer). Never used to trust a version. Kept on this
   * computer only.
   */
  previousBackupKeys?: string[];
  /**
   * The sealed keys (each the backup key sealed with a vault key) of the versions this computer
   * moved on from, newest last, at most 16 (account.ts adoptVersion): a vault key that opens one of
   * them but not the latest version is an old vault served again, which this computer never seals
   * the account's keys with (account.ts anchor).
   */
  retiredSeals?: string[];
  /**
   * Per person, keys of theirs this computer saw them move on from, newest last, at most 128 each:
   * when the person here accepts a newer key of theirs, the one accepted before, each one shown
   * here as theirs while the change waited, and those their history listed before the new one.
   * A set-up person never goes back to such a key, so it is never offered again (contacts.ts
   * observe), whatever a server gone back names. They open nothing. Kept on this computer only.
   */
  movedOn?: Record<string, string[]>;
  /** Computers announced as joined (account.ts joined), until the person dismisses them. */
  announced?: JoinedDevice[];
  /** The backup alert (account.ts alert), until the person dismisses it. */
  alert?: "untrusted-backup" | "tampered" | null;
  /**
   * The version this computer trusted when it said its backup had changes it couldn't check: once
   * the server's latest is that one again, the changes are gone (the server was made honest), and
   * so is the alert. Written over since, it stays until dismissed.
   */
  untrustedSince?: number;
  /** After a removal, the computers that joined while the removed one was in, until dismissed. */
  joinedWhile?: JoinedWhile | null;
}

/** A computer's keys as first seen here. */
export interface KnownDevice {
  publicKey: JsonWebKey;
  signingKey?: JsonWebKey;
  proof?: string;
  /** When this computer took it in (absent for computers taken in before this was kept). */
  takenAt?: string;
}

/** A computer as announced to the person. */
export interface JoinedDevice {
  id: string;
  name: string;
  platform: string;
}

/** The computers that joined while `removed` (its name) was in the account. */
export interface JoinedWhile {
  removed: string;
  devices: JoinedDevice[];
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

export async function newDevice(): Promise<Pick<LocalAccount, "deviceId" | "deviceKey" | "signingKey">> {
  return { deviceId: toBase64Url(randomBytes(12)), deviceKey: await generateDeviceKey(), signingKey: await generateSigningKey() };
}

type StoredRecord = Omit<LocalAccount, "deviceKey" | "signingKey" | "legacyKey" | "sealedKey"> & {
  deviceKey: DeviceKeyPair | KeyPairJwk;
  signingKey?: DeviceKeyPair;
  legacyKey?: StoredKey | null;
  sealedKey?: string | null;
};

/** A record from before: its device key made unextractable, a signing key, the fields added since. */
async function upgraded(stored: StoredRecord): Promise<{ account: LocalAccount; changed: boolean }> {
  const device = stored.deviceKey;
  const jwk = typeof (device.privateKey as JsonWebKey).d === "string" ? (device.privateKey as JsonWebKey) : null;
  const account: LocalAccount = {
    ...stored,
    deviceKey: jwk ? { publicKey: device.publicKey, privateKey: await importDevicePrivate(jwk) } : (device as DeviceKeyPair),
    signingKey: stored.signingKey ?? (await generateSigningKey()),
    legacyKey: stored.legacyKey ?? null,
    sealedKey: stored.sealedKey ?? null,
  };
  return { account, changed: !!jwk || !stored.signingKey || stored.legacyKey === undefined || stored.sealedKey === undefined };
}

/** The account's record on this computer, made on first use. */
export async function loadAccount(idb: IDBFactory, userId: string): Promise<LocalAccount> {
  const stored = await transact(idb, ACCOUNTS, "readonly", (s) => {
    const req = s.get(userId);
    return () => req.result as StoredRecord | undefined;
  });
  if (stored) {
    const { account, changed } = await upgraded(stored);
    if (changed) await saveAccount(idb, account);
    return account;
  }
  const fresh: LocalAccount = {
    userId, ...(await newDevice()), installKey: null, legacyKey: null, ring: null, backupKey: null, sealedKey: null, version: 0,
    contacts: {}, conversationKeys: {},
  };
  // Two windows starting at once keep whichever was written first.
  const kept = await transact(idb, ACCOUNTS, "readwrite", (s) => {
    let found: StoredRecord | null = null;
    const req = s.get(userId);
    req.onsuccess = () => {
      if (req.result) found = req.result as StoredRecord;
      else s.put(fresh, userId);
    };
    return () => found;
  });
  return kept ? (await upgraded(kept)).account : fresh;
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
