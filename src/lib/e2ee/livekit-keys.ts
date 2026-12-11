import { BaseKeyProvider, KeyProviderEvent, type KeyInfo } from "livekit-client";

/**
 * Frame keys for one LiveKit room in an end-to-end encrypted call (docs/E2EE.md, "Frame keys").
 *
 * Each participant has its own key per epoch: the 32-byte frame secret the call's MLS group
 * exports for them. LiveKit derives the AES-GCM frame key from those bytes with PBKDF2 (100,000
 * rounds of SHA-256, salt `LKFrameEncryptionKey`), exactly as the desktop app's native engine
 * (`crates/flux-voice`, `VoiceClient::set_e2ee_key`) and iOS do, so every client decrypts every
 * other. Keys sit in a ring of 16 per participant at index `epoch mod 16`; receivers pick the key
 * by the index each frame carries, so old and new keys both work while a change goes round.
 *
 * LiveKit can't forget a key, so a key nobody may use any more is overwritten with random bytes
 * (`retain`): a member's keys older than the epoch before the current one, and every key
 * of someone who left the group. Use one provider per room connection (`new Room({ encryption:
 * { keyProvider, worker } })`): one call's keys must not outlive it. The webview only decrypts with
 * it; everything the app sends, the native engine encrypts.
 *
 * Each key handed to LiveKit costs its worker a derivation: PBKDF2's 100,000 rounds, 13 ms of one
 * core in the macOS webview and 6 ms in Chromium's, one after another in the worker's queue. So
 * each key goes to the worker once: livekit-client asks for every key again (`getKeys`) whenever a
 * track is published in the room and whenever the room (re)connects, up to 16 slots for each of
 * everyone's two screen room identities each time (64 when one member went live in a call of two),
 * and a new track's decryption waited behind them (`getKeys` below). And a slot is overwritten with random bytes
 * the worker derives with HKDF, which costs nothing: nobody can know the key either way (`wipe`).
 */
export class FluxKeyProvider extends BaseKeyProvider {
  static readonly KEY_RING_SIZE = 16;
  static readonly KEY_LENGTH = 32;

  /** Ring slots holding a real key, by identity. */
  private readonly installed = new Map<string, Set<number>>();
  /** Key changes, one at a time, so they reach LiveKit's worker in the order they were asked for. */
  private queue: Promise<void> = Promise.resolve();
  /** Keys set while no worker was listening (`identity-index`), which the next one still needs. */
  private readonly undelivered = new Set<string>();
  /** A worker's manager started listening since keys were last asked for: it needs every key. */
  private handover = false;

  constructor() {
    super({
      sharedKey: false,
      keyringSize: FluxKeyProvider.KEY_RING_SIZE,
      // Keys come from the group, never from ratcheting: a frame that does not decrypt is dropped,
      // not used as a reason to derive (and install) a different key.
      ratchetWindowSize: 0,
      // ratchetSalt (the PBKDF2 salt) and failureTolerance stay at livekit-client's defaults.
    });
    // livekit-client's E2EE manager hands each key to its worker as it is set (`SetKey`), and
    // registers for that when it takes this provider on.
    (this as unknown as NewListenerEmitter).on("newListener", (event) => {
      if (event === KeyProviderEvent.SetKey) this.handover = true;
    });
  }

  /**
   * The keys livekit-client's E2EE manager hands its worker when the worker starts, a track is
   * published or the room connects: every key for a manager that has not had them yet (one that
   * just took this provider on), and otherwise only those set while no worker was listening. The
   * worker keeps every key it is given for as long as it runs (each participant's ring of 16), so
   * handing it one again would only derive it again.
   */
  override getKeys(): KeyInfo[] {
    const all = super.getKeys();
    if (this.handover) {
      this.handover = false;
      this.undelivered.clear();
      return all;
    }
    if (this.undelivered.size === 0) return [];
    const pending = all.filter((info) => this.undelivered.has(slotName(info.participantIdentity, info.keyIndex)));
    this.undelivered.clear();
    return pending;
  }

  /**
   * Installs `bytes` (the frame secret) for participant `identity` at ring index `index`.
   * Resolves once the key material is handed to LiveKit (its worker derives the AES key).
   */
  setKey(identity: string, index: number, bytes: Uint8Array): Promise<void> {
    try {
      checkIndex(index);
      if (bytes.length !== FluxKeyProvider.KEY_LENGTH) {
        throw new RangeError(`a frame key is ${FluxKeyProvider.KEY_LENGTH} bytes, not ${bytes.length}`);
      }
    } catch (err) {
      return Promise.reject(err);
    }
    // Copied so the caller's buffer can be wiped or reused.
    const key = new Uint8Array(bytes);
    return this.run(async () => {
      await this.install(identity, index, key);
      let slots = this.installed.get(identity);
      if (!slots) this.installed.set(identity, (slots = new Set()));
      slots.add(index);
    });
  }

  /**
   * Keeps only the keys frames of the group may use (docs/E2EE.md, "The key schedule"): for each
   * of `identities` (the room identities of its members), the slots of `liveEpochs`; for anyone
   * else, none (all 16 slots overwritten). Keys set before this call count, ones set after it
   * don't. Resolves once every overwrite is handed to LiveKit.
   */
  retain(liveEpochs: readonly number[], identities: readonly string[]): Promise<void> {
    const ring = FluxKeyProvider.KEY_RING_SIZE;
    const keep = new Set(liveEpochs.map((epoch) => epoch % ring));
    const members = new Set(identities);
    return this.run(async () => {
      for (const [identity, slots] of [...this.installed]) {
        if (!members.has(identity)) {
          await this.wipe(identity, allSlots());
          continue;
        }
        await this.wipe(identity, [...slots].filter((index) => !keep.has(index)));
      }
    });
  }

  /** Identities holding a real key. */
  holders(): string[] {
    return [...this.installed.keys()];
  }

  /**
   * Random bytes at each of `indices` for `identity`. Runs inside the queue. They go in as HKDF
   * key material, which LiveKit's worker derives from in well under a millisecond, where PBKDF2
   * takes 13 ms each in the macOS webview (16 for everyone who leaves, under each of their two
   * identities). The slot's AES key is as unknowable either way, and no member's key is ever given
   * as HKDF material, so no frame decrypts under it.
   */
  private async wipe(identity: string, indices: number[]): Promise<void> {
    const slots = this.installed.get(identity);
    for (const index of indices) {
      await this.install(identity, index, crypto.getRandomValues(new Uint8Array(FluxKeyProvider.KEY_LENGTH)), "HKDF");
      slots?.delete(index);
    }
    if (slots?.size === 0) this.installed.delete(identity);
  }

  private run(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => {});
    return next;
  }

  private async install(
    identity: string,
    index: number,
    key: Uint8Array<ArrayBuffer>,
    algorithm: "PBKDF2" | "HKDF" = "PBKDF2",
  ): Promise<void> {
    // Raw bytes as PBKDF2 key material, the import livekit-client uses for passphrase keys: its
    // worker then derives with PBKDF2, the native engine's derivation. (An ArrayBuffer given to
    // ExternalE2EEKeyProvider would be imported for HKDF instead, which the native side would not
    // match.) Only overwrites go in as HKDF (`wipe`).
    const material = await crypto.subtle.importKey("raw", key, algorithm, false, ["deriveBits", "deriveKey"]);
    // With nobody listening, the key reaches a worker only when its manager asks (`getKeys`).
    if (this.listenerCount(KeyProviderEvent.SetKey) === 0) this.undelivered.add(slotName(identity, index));
    this.onSetEncryptionKey(material, identity, index);
  }
}

/** What `on("newListener")` hands a listener: livekit-client's EventEmitter has it, its types don't. */
interface NewListenerEmitter {
  on(event: "newListener", listener: (event: string | symbol) => void): unknown;
}

/** A key's place in BaseKeyProvider's map: one participant's slot. */
function slotName(identity: string | undefined, index: number | undefined): string {
  return `${identity ?? "shared"}-${index ?? 0}`;
}

function allSlots(): number[] {
  return Array.from({ length: FluxKeyProvider.KEY_RING_SIZE }, (_, index) => index);
}

function checkIndex(index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= FluxKeyProvider.KEY_RING_SIZE) {
    throw new RangeError(`key index ${index} is outside the ring of ${FluxKeyProvider.KEY_RING_SIZE}`);
  }
}
