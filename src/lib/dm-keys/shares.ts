// What a re-share may hold (docs/E2EE.md, "Re-sharing history"). It comes from the other person,
// who may not mean well: only a list of AES-256 keys is taken, and only so many.
import { isConversationKey } from "./ring.js";

/** Conversation keys one share may carry: a person's keys times the other's, generously. */
const MAX_SHARED_KEYS = 256;
/** Shares read per conversation, the newest (the server keeps 16 per sender). */
export const MAX_SHARES = 16;
/**
 * The longest share this app makes, sealed and in base64: MAX_SHARED_KEYS keys of 44 characters in
 * JSON is about 12 KB, about 16 KB sealed. A longer one isn't tried: it can't be one this app sent,
 * and trying it costs work.
 */
export const MAX_SHARE_LEN = 20 * 1024;

/** The keys in an opened share, or null when it isn't a share this app takes. */
export function sharedKeys(plain: Uint8Array): string[] | null {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
  } catch {
    return null;
  }
  const keys = typeof body === "object" && body !== null ? (body as { keys?: unknown }).keys : undefined;
  if (!Array.isArray(keys) || keys.length > MAX_SHARED_KEYS || !keys.every(isConversationKey)) return null;
  return keys;
}
