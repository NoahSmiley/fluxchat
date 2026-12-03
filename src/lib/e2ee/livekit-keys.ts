import { BaseKeyProvider } from "livekit-client";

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
 * Use one provider per room connection (`new Room({ encryption: { keyProvider, worker } })`): a
 * provider never forgets a key, and one call's keys must not outlive it.
 *
 * The local identity is different from the native engine. In livekit-client, setting the LOCAL
 * participant's key also switches our sender to that index immediately (the worker's key handler
 * moves its current index, which is what it encrypts with). So "install now, switch at
 * `e2ee_execute`" means: install the other members' keys when the epoch changes, and set our own
 * key for the new epoch only on `e2ee_execute`. The native engine instead keeps installing and
 * switching apart (`set_e2ee_key` then `set_send_key_index`).
 */
export class FluxKeyProvider extends BaseKeyProvider {
  static readonly KEY_RING_SIZE = 16;
  static readonly KEY_LENGTH = 32;

  constructor() {
    super({
      sharedKey: false,
      keyringSize: FluxKeyProvider.KEY_RING_SIZE,
      // Keys come from the group, never from ratcheting: a frame that does not decrypt is dropped,
      // not used as a reason to derive (and install) a different key.
      ratchetWindowSize: 0,
      // ratchetSalt (the PBKDF2 salt) and failureTolerance stay at livekit-client's defaults.
    });
  }

  /**
   * Installs `bytes` (the frame secret) for participant `identity` at ring index `index`.
   * Resolves once the key material is handed to LiveKit (its worker derives the AES key).
   */
  async setKey(identity: string, index: number, bytes: Uint8Array): Promise<void> {
    if (!Number.isInteger(index) || index < 0 || index >= FluxKeyProvider.KEY_RING_SIZE) {
      throw new RangeError(`key index ${index} is outside the ring of ${FluxKeyProvider.KEY_RING_SIZE}`);
    }
    if (bytes.length !== FluxKeyProvider.KEY_LENGTH) {
      throw new RangeError(`a frame key is ${FluxKeyProvider.KEY_LENGTH} bytes, not ${bytes.length}`);
    }
    // Raw bytes as PBKDF2 key material, the import livekit-client uses for passphrase keys:
    // its worker then derives with PBKDF2, the native engine's derivation. (An ArrayBuffer given to
    // ExternalE2EEKeyProvider would be imported for HKDF instead, which the native side would not
    // match.) Copied so the caller's buffer can be wiped or reused.
    const material = await crypto.subtle.importKey("raw", new Uint8Array(bytes), "PBKDF2", false, [
      "deriveBits",
      "deriveKey",
    ]);
    this.onSetEncryptionKey(material, identity, index);
  }
}
