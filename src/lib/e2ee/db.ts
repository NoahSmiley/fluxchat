// IndexedDB for call encryption, apart from the DM keys in src/lib/crypto.ts.

const DB_NAME = "flux-e2ee";
export const IDENTITY_STORE = "identity";
export const KNOWN_KEYS_STORE = "known-keys";

export function settle<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openE2eeDb(): Promise<IDBDatabase> {
  const open = indexedDB.open(DB_NAME, 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore(IDENTITY_STORE);
    open.result.createObjectStore(KNOWN_KEYS_STORE);
  };
  return settle(open);
}

/** Runs `run` in one transaction and resolves with what it returns once the transaction commits. */
export async function inTransaction<T>(
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => () => T,
): Promise<T> {
  const db = await openE2eeDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const result = run(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(result());
      tx.onerror = () => reject(tx.error ?? new Error(`${storeName}: transaction failed`));
      tx.onabort = () => reject(tx.error ?? new Error(`${storeName}: transaction aborted`));
    });
  } finally {
    db.close();
  }
}
