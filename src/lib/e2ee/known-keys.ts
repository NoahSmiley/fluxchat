// The device fingerprints this client has seen for each user in calls, so it can say when
// someone turns up with a key it hasn't seen for them before (a new device, a reinstall, or
// someone else). The first sighting of a user is just remembered.
import { KNOWN_KEYS_STORE, inTransaction } from "./db";

/** Fingerprints kept per user; the oldest are forgotten past this. */
const MAX_PER_USER = 32;

export interface KnownKeysStore {
  get(userId: string): Promise<string[] | undefined>;
  set(userId: string, fingerprints: string[]): Promise<void>;
}

export interface NewDeviceKey {
  userId: string;
  fingerprint: string;
  /** The fingerprints seen for this user before, oldest first. */
  previously: string[];
}

function indexedDbKnownKeys(): KnownKeysStore {
  return {
    async get(userId) {
      const stored = await inTransaction(KNOWN_KEYS_STORE, "readonly", (store) => {
        const req = store.get(userId);
        return () => req.result as unknown;
      });
      return Array.isArray(stored) ? stored.filter((f): f is string => typeof f === "string") : undefined;
    },
    async set(userId, fingerprints) {
      await inTransaction(KNOWN_KEYS_STORE, "readwrite", (store) => {
        store.put(fingerprints, userId);
        return () => undefined;
      });
    },
  };
}

export class KnownKeys {
  private readonly cache = new Map<string, string[]>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: KnownKeysStore = indexedDbKnownKeys()) {}

  /**
   * Remembers every (user, fingerprint) in the roster and returns the ones that are new for a
   * user already known with other fingerprints. Calls are serialised.
   */
  observe(roster: readonly { userId: string; fingerprint: string }[]): Promise<NewDeviceKey[]> {
    const run = this.queue.then(() => this.record(roster));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async record(roster: readonly { userId: string; fingerprint: string }[]): Promise<NewDeviceKey[]> {
    const notices: NewDeviceKey[] = [];
    for (const { userId, fingerprint } of roster) {
      let known = this.cache.get(userId);
      if (!known) {
        known = (await this.store.get(userId)) ?? [];
        this.cache.set(userId, known);
      }
      if (known.includes(fingerprint)) continue;
      if (known.length > 0) notices.push({ userId, fingerprint, previously: [...known] });
      const next = [...known, fingerprint].slice(-MAX_PER_USER);
      this.cache.set(userId, next);
      await this.store.set(userId, next);
    }
    return notices;
  }
}
