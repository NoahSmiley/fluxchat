import { API_BASE } from "./serverUrl.js";

/**
 * Avatars and profile headers the server keeps as files (crates/server/src/profile_images.rs). It
 * sends them as absolute URLs on its public address, for older apps that use the value as it is;
 * this app takes the file's name only and loads it from the server it talks to, so they always
 * come from that server, even where the public address differs (the dev server's proxy).
 */
const STORED = /^(?:https?:\/\/[^/?#]+)?\/api\/profile-images\/([0-9a-f]{64}\.(?:png|jpg|gif|webp))$/;

/** Where to load a stored avatar or header from, or undefined when `value` isn't one. */
export function storedProfileImageUrl(value: string | null | undefined): string | undefined {
  const name = value ? STORED.exec(value)?.[1] : undefined;
  return name && `${API_BASE}/profile-images/${name}`;
}

/** An avatar's `src`: a stored image from this server; anything else (an older inline image) as it is. */
export function avatarUrl(value: string | null | undefined): string | undefined {
  return storedProfileImageUrl(value) ?? (value || undefined);
}
