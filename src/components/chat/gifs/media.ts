import type { GifMedia } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";

/**
 * Where a GIF's medium is served: the server's media proxy, by its id. The picker and a DM's own
 * GIF use this one address, so a GIF you sent comes from the browser's cache.
 */
export function gifSrc(media: GifMedia): string {
  return `${API_BASE}/embed-media/${encodeURIComponent(media.id)}`;
}
