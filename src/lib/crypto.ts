// DM message encryption on Web Crypto (docs/E2EE.md, "Messages"). A conversation key comes from
// the ECDH secret of two P-256 keys (one of each person's) via HKDF-SHA256. Messages are AES-256-GCM
// with the 12-byte IV prepended, base64-encoded. Two formats:
// - v1 (0.6): base64(IV || ciphertext), with no associated data. Still read; sent only to people
//   who aren't set up, whose 0.6 apps read nothing else.
// - v2: "v2:" message id ":" sender's key id ":" recipient's key id ":" set up (1 or 0) ":"
//   base64(IV || ciphertext), its associated data binding the conversation, the sender, both keys,
//   the id (the server stores the message under that id) and whether the sender's account is set
//   up: a message can't be passed off as the other person's, nor shown again under another id, and
//   a person who set up says so in their own messages, where the server can't change it.
// Every parameter here is part of the stored and wire format: changing one makes existing messages
// unreadable. Which keys exist and where they live is src/lib/dm-keys/.
import { fromBase64, toBase64 } from "./e2ee/base64.js";

const IV_BYTES = 12;
const V2 = "v2";
const V2_LABEL = "flux-dm-message-v2";
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_ID = /^[A-Za-z0-9_-]{43}$/;

/**
 * What a v2 message names: its id, the ids of the sender's key and the recipient's key it is sealed
 * with, and whether the sender's account is set up (has a key backup).
 */
export interface MessageHeader {
  id: string;
  from: string;
  to: string;
  setUp: boolean;
}

/** Where a message sits: its conversation and who sent it, as the server says. */
export interface MessageContext {
  dmChannelId: string;
  senderId: string;
}

/** Both members of a DM derive the same key from their own private key and the other's public key. */
export async function deriveDMKey(myPrivate: CryptoKey, theirPublic: CryptoKey, dmChannelId: string): Promise<CryptoKey> {
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: theirPublic }, myPrivate, 256);
  const hkdfKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const encoder = new TextEncoder();
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(dmChannelId), info: encoder.encode("flux-dm") },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

/** v1: base64(IV || ciphertext) */
export async function encrypt(plaintext: string, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return toBase64(new Uint8Array([...iv, ...new Uint8Array(ciphertext)]));
}

/** v1. Throws when `key` is not the one the message was sealed with. */
export async function decrypt(sealed: string, key: CryptoKey): Promise<string> {
  const data = fromBase64(sealed);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, IV_BYTES) }, key, data.slice(IV_BYTES));
  return new TextDecoder().decode(plaintext);
}

/** A new message's id, as the server stores it. */
export const newMessageId = (): string => crypto.randomUUID();

/** A v2 message's header; null for a v1 message, or anything that isn't one. */
export function messageHeader(sealed: string): MessageHeader | null {
  const [version, id, from, to, setUp, body, ...rest] = sealed.split(":");
  if (version !== V2 || rest.length > 0 || !body || !MESSAGE_ID.test(id) || !KEY_ID.test(from) || !KEY_ID.test(to)) return null;
  if (setUp !== "0" && setUp !== "1") return null;
  return { id, from, to, setUp: setUp === "1" };
}

/**
 * What a v2 message's associated data binds: label 0 conversation 0 sender 0 from 0 to 0 id 0
 * set up (1 or 0) 0, as UTF-8.
 */
function associatedData(context: MessageContext, header: MessageHeader): Uint8Array<ArrayBuffer> {
  const parts = [V2_LABEL, context.dmChannelId, context.senderId, header.from, header.to, header.id, header.setUp ? "1" : "0"];
  return new TextEncoder().encode(parts.map((p) => `${p}\0`).join(""));
}

/** v2: sealed for `context` under `header`. */
export async function encryptV2(plaintext: string, key: CryptoKey, context: MessageContext, header: MessageHeader): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: associatedData(context, header) },
    key,
    new TextEncoder().encode(plaintext),
  );
  const body = toBase64(new Uint8Array([...iv, ...new Uint8Array(ciphertext)]));
  return [V2, header.id, header.from, header.to, header.setUp ? "1" : "0", body].join(":");
}

/**
 * v2. Throws unless `key` sealed it for `context` under the header it carries: another
 * conversation, another sender, other keys or another id don't open.
 */
export async function decryptV2(sealed: string, key: CryptoKey, context: MessageContext): Promise<string> {
  const header = messageHeader(sealed);
  if (!header) throw new Error("not a v2 message");
  const data = fromBase64(sealed.slice(sealed.lastIndexOf(":") + 1));
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: data.slice(0, IV_BYTES), additionalData: associatedData(context, header) },
    key,
    data.slice(IV_BYTES),
  );
  return new TextDecoder().decode(plaintext);
}
