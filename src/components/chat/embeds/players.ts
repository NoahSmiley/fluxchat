import type { Embed, EmbedPlayer } from "@/types/shared.js";

/**
 * Players built on this computer from a link alone, for messages the server can't read (DMs,
 * docs/E2EE.md, "Links and search"): nothing is fetched to build them, from the server or the site.
 * Only YouTube, Vimeo, SoundCloud and Spotify, as the server builds them for channels
 * (crates/server/src/embeds/providers/): the same ids from the same link shapes, the same embed
 * addresses, which embeds/layout.ts checks again. A player loads only when the person asks for it.
 */

/** `host` is `domain` or one of its subdomains. */
function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function segments(url: URL): string[] {
  return url.pathname.split("/").filter(Boolean);
}

/** "90", "90s", "1m30s", "1h2m3s": seconds, or null. */
function seconds(raw: string): number | null {
  if (/^\d+$/.test(raw)) return Number(raw);
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(raw);
  if (!parts || !raw) return null;
  const [, h = "0", m = "0", s = "0"] = parts;
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

/** Watch pages (www, m., music.), youtu.be, Shorts, live and embed addresses. */
function youtube(url: URL): EmbedPlayer | null {
  const host = url.hostname;
  const path = segments(url);
  let id: string | null | undefined;
  if (hostIs(host, "youtu.be")) id = path[0];
  else if (hostIs(host, "youtube.com") || hostIs(host, "youtube-nocookie.com")) {
    if (path[0] === "watch") id = url.searchParams.get("v");
    else if (["shorts", "live", "embed", "v"].includes(path[0])) id = path[1];
  }
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const time = [...url.searchParams].find(([key]) => key === "t" || key === "start")?.[1];
  const start = time ? seconds(time) : null;
  const src = `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0${start ? `&start=${start}` : ""}`;
  return { kind: "youtube", src, width: 1280, height: 720 };
}

/** `vimeo.com/{id}`, with its private hash when unlisted (`/{id}/{hash}`), channels, and the player's own address. */
function vimeo(url: URL): EmbedPlayer | null {
  const host = url.hostname;
  if (!hostIs(host, "vimeo.com")) return null;
  const path = segments(url);
  const player = host === "player.vimeo.com";
  let id: string | undefined;
  let hash: string | null | undefined;
  if (player && path[0] === "video") [id, hash] = [path[1], url.searchParams.get("h")];
  else if (path[0] === "channels") id = path[2];
  else if (!player) [id, hash] = [path[0], path[1]];
  if (!id || !/^\d{1,12}$/.test(id)) return null;
  const unlisted = hash && /^[0-9a-f]{6,20}$/.test(hash) ? `&h=${hash}` : "";
  return { kind: "vimeo", src: `https://player.vimeo.com/video/${id}?autoplay=1&dnt=1${unlisted}`, width: 1280, height: 720 };
}

/** What the server's SoundCloud pages aren't: their first path segment. */
const SOUNDCLOUD_PAGES = new Set(["discover", "stream", "search", "you", "upload", "charts", "pages", "terms-of-use", "settings"]);

/** As application/x-www-form-urlencoded writes it (the server's `form_urlencoded`). */
function formEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%20/g, "+");
}

/** `soundcloud.com/{artist}/{track}` and `/{artist}/sets/{name}`. */
function soundcloud(url: URL): EmbedPlayer | null {
  if (!["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"].includes(url.hostname)) return null;
  const path = segments(url);
  if (path.length < 2 || SOUNDCLOUD_PAGES.has(path[0])) return null;
  const track = formEncode(`https://soundcloud.com${url.pathname}`);
  const src = `https://w.soundcloud.com/player/?url=${track}&auto_play=true&visual=false&show_comments=false&hide_related=true`;
  return { kind: "soundcloud", src, width: 456, height: 166 };
}

const SPOTIFY_ITEMS = new Set(["track", "album", "playlist", "episode", "show", "artist"]);

/** `open.spotify.com/{intl-xx/}{track|album|playlist|episode|show|artist}/{id}`. */
function spotify(url: URL): EmbedPlayer | null {
  if (url.hostname !== "open.spotify.com") return null;
  const path = segments(url);
  if (path[0]?.startsWith("intl-")) path.shift();
  const [kind, id] = path;
  if (!kind || !SPOTIFY_ITEMS.has(kind) || !id || !/^[A-Za-z0-9]{22}$/.test(id)) return null;
  // Compact for one track or episode, taller for lists.
  const height = kind === "track" || kind === "episode" ? 80 : 352;
  return { kind: "spotify", src: `https://open.spotify.com/embed/${kind}/${id}?utm_source=generator&theme=0`, width: 456, height };
}

const PROVIDERS: Record<EmbedPlayer["kind"], { name: string; url: string; kind: Embed["kind"] }> = {
  youtube: { name: "YouTube", url: "https://www.youtube.com", kind: "video" },
  vimeo: { name: "Vimeo", url: "https://vimeo.com", kind: "video" },
  soundcloud: { name: "SoundCloud", url: "https://soundcloud.com", kind: "rich" },
  spotify: { name: "Spotify", url: "https://open.spotify.com", kind: "rich" },
};

/** The site's player for `link`, as an embed with nothing else in it; null for any other link. */
export function playerEmbed(link: string): Embed | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const player = youtube(url) ?? vimeo(url) ?? soundcloud(url) ?? spotify(url);
  if (!player) return null;
  const { name, url: home, kind } = PROVIDERS[player.kind];
  return { url: link, kind, provider: { name, url: home }, player };
}
