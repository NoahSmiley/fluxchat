import type { Embed, EmbedField, EmbedMedia, EmbedPlayer } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";

/**
 * How an embed is laid out, decided from its data alone, so every size is known before anything
 * loads and nothing moves when it does.
 *
 * - A link straight to an image, a GIF (Tenor, Giphy) or a video file is the media alone.
 * - Everything else is a card: an edge in the site's color; provider, author, the title as a link,
 *   the description; a small thumbnail beside the text, or large images under it; a player; a
 *   footer.
 */

/** Large images, videos and players inside a card. */
export const CARD_MEDIA = { width: 400, height: 300 } as const;
/** A thumbnail beside the text. */
export const THUMBNAIL = { width: 80, height: 80 } as const;
/** Media standing alone (the same box as image attachments). */
export const BARE_MEDIA = { width: 420, height: 320 } as const;
/** Two to four images share this box as a grid. */
export const GALLERY = { width: 400, height: 300 } as const;

export interface Size {
  width: number;
  height: number;
}

/**
 * The size of `w` x `h` scaled down (never up) to fit `max`. Unknown sizes fill `max` at the
 * `fallback` aspect ratio (default: `max`'s own).
 */
export function fit(w: number | undefined, h: number | undefined, max: Size, fallback?: Size): Size {
  if (!w || !h || w <= 0 || h <= 0) {
    const aspect = fallback ? fallback.width / fallback.height : max.width / max.height;
    const width = Math.min(max.width, Math.round(max.height * aspect));
    return { width, height: Math.round(width / aspect) };
  }
  const scale = Math.min(1, max.width / w, max.height / h);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** Hosts whose players may be framed; the server builds the addresses, this checks them again. */
const PLAYER_HOSTS: Record<EmbedPlayer["kind"], string[]> = {
  youtube: ["www.youtube-nocookie.com", "www.youtube.com"],
  vimeo: ["player.vimeo.com"],
  spotify: ["open.spotify.com"],
  soundcloud: ["w.soundcloud.com"],
};

function isSafePlayer(player: EmbedPlayer | undefined): player is EmbedPlayer {
  if (!player) return false;
  try {
    const src = new URL(player.src);
    return src.protocol === "https:" && (PLAYER_HOSTS[player.kind] ?? []).includes(src.hostname);
  } catch {
    return false;
  }
}

/** http(s) addresses only; anything else isn't a link. */
export function safeHref(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function safeColor(color: string | undefined): string | undefined {
  return color && /^#[0-9a-f]{6}$/i.test(color) ? color : undefined;
}

/** Stand-in media for the dev fixture (/__chat); real media come from the server's proxy. */
export const fixtureMediaUrls = new Map<string, string>();

/** A video (or anything played as it is) from the proxy. Images use `imageSrc`. */
export function mediaSrc(media: EmbedMedia): string {
  return fixtureMediaUrls.get(media.id) ?? `${API_BASE}/embed-media/${encodeURIComponent(media.id)}`;
}

/** Device pixels per CSS pixel, from 1 to 2: enough for a sharp image on a HiDPI display. */
function pixelRatio(): number {
  const ratio = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  return Math.min(Math.max(ratio, 1), 2);
}

/**
 * An image from the proxy, scaled for a box `cssWidth` CSS pixels wide on this display. The
 * server rounds the width up to one it serves and never scales an image up.
 */
export function imageSrc(media: EmbedMedia, cssWidth: number): string {
  const fixture = fixtureMediaUrls.get(media.id);
  if (fixture) return fixture;
  const width = Math.max(1, Math.ceil(cssWidth * pixelRatio()));
  return `${API_BASE}/embed-media/${encodeURIComponent(media.id)}?w=${width}`;
}

/**
 * How wide an image must be to cover `box` (`object-fit: cover`): wider when it is wider than the
 * box. Rounded down, so a box `fit` made for the image (its height rounded) asks for the box's own
 * width rather than a pixel more, which could tip the request into the next served width.
 */
export function coverWidth(media: EmbedMedia, box: Size): number {
  if (!media.width || !media.height) return box.width;
  return Math.max(box.width, Math.floor((box.height * media.width) / media.height));
}

/** The image viewer's copy: as large as it could be shown on this screen. */
export function viewerSrc(media: EmbedMedia): string {
  const screen = typeof window === "undefined" ? undefined : window.screen;
  const box = { width: screen?.width || 1920, height: screen?.height || 1080 };
  return imageSrc(media, fit(media.width, media.height, box).width);
}

/** Players that take the media area (16:9 video) versus a strip under the text (audio). */
type PlayerStyle = "frame" | "strip";

export interface CardLayout {
  kind: "card";
  embed: Embed;
  color?: string;
  href: string;
  titleHref: string;
  thumbnail?: EmbedMedia;
  images: EmbedMedia[];
  video?: EmbedMedia;
  player?: { player: EmbedPlayer; style: PlayerStyle; poster?: EmbedMedia; size: Size };
  fields: EmbedField[][];
  /** Lines of description shown before it's cut. */
  descriptionLines: number;
}

export type EmbedLayout =
  | { kind: "image"; embed: Embed; media: EmbedMedia; size: Size }
  | { kind: "gifv"; embed: Embed; media: EmbedMedia; size: Size }
  | { kind: "video"; embed: Embed; media: EmbedMedia; size: Size }
  | CardLayout;

/** Inline fields share a row, up to three; a full-width field takes its own. */
export function fieldRows(fields: EmbedField[] = []): EmbedField[][] {
  const rows: EmbedField[][] = [];
  for (const field of fields) {
    const last = rows[rows.length - 1] as EmbedField[] | undefined;
    if (field.inline && last && last.length < 3 && last.every((f) => f.inline)) last.push(field);
    else rows.push([field]);
  }
  return rows;
}

/** The layout for an embed, or null when there is nothing to show. */
export function layoutEmbed(embed: Embed): EmbedLayout | null {
  const href = safeHref(embed.url);
  if (!href) return null;
  const images = (embed.images ?? []).filter((m) => m.id);
  const bareText = !embed.title && !embed.description;

  if (embed.kind === "image" && images[0] && bareText) {
    const media = images[0];
    return { kind: "image", embed, media, size: fit(media.width, media.height, BARE_MEDIA) };
  }
  if (embed.kind === "gifv" && embed.video?.id) {
    const media = embed.video;
    return { kind: "gifv", embed, media, size: fit(media.width, media.height, BARE_MEDIA, { width: 16, height: 9 }) };
  }
  if (embed.kind === "video" && embed.video?.id && bareText && !embed.player) {
    const media = embed.video;
    return { kind: "video", embed, media, size: fit(media.width, media.height, BARE_MEDIA, { width: 16, height: 9 }) };
  }

  const player = isSafePlayer(embed.player) ? embed.player : undefined;
  let thumbnail = embed.thumbnail?.id ? embed.thumbnail : undefined;
  let cardImages = images.slice(0, 4);
  let playerLayout: CardLayout["player"];
  if (player) {
    const frame = player.kind === "youtube" || player.kind === "vimeo";
    if (frame) {
      // The video's still stands in for the player until it's asked for.
      const poster = cardImages[0] ?? thumbnail;
      cardImages = [];
      thumbnail = undefined;
      playerLayout = { player, style: "frame", poster, size: fit(player.width, player.height, CARD_MEDIA, { width: 16, height: 9 }) };
    } else {
      playerLayout = { player, style: "strip", size: { width: CARD_MEDIA.width, height: Math.min(player.height, 380) } };
    }
  }
  const video = embed.video?.id ? embed.video : undefined;
  const layout: CardLayout = {
    kind: "card",
    embed,
    color: safeColor(embed.color),
    href,
    titleHref: safeHref(embed.titleUrl) ?? href,
    thumbnail,
    images: video ? [] : cardImages,
    video,
    player: playerLayout,
    fields: fieldRows(embed.fields),
    descriptionLines: embed.kind === "rich" ? 12 : 4,
  };
  const empty = !embed.title && !embed.description && !embed.author && !layout.thumbnail
    && layout.images.length === 0 && !layout.video && !layout.player && layout.fields.length === 0;
  return empty ? null : layout;
}

/**
 * The cells of a 2 to 4 image grid, as CSS grid areas over a 2x2 grid: two side by side, three
 * as one tall and two stacked, four as a square.
 */
export function galleryAreas(count: number): string[] {
  if (count === 2) return ["1 / 1 / 3 / 2", "1 / 2 / 3 / 3"];
  if (count === 3) return ["1 / 1 / 3 / 2", "1 / 2 / 2 / 3", "2 / 2 / 3 / 3"];
  return ["1 / 1 / 2 / 2", "1 / 2 / 2 / 3", "2 / 1 / 3 / 2", "2 / 2 / 3 / 3"];
}

/** The box of cell `index` in a grid of `count` images: half the gallery wide, full or half height. */
export function galleryCell(count: number, index: number): Size {
  const tall = count === 2 || (count === 3 && index === 0);
  return { width: GALLERY.width / 2, height: tall ? GALLERY.height : GALLERY.height / 2 };
}

/** Media that can stand in for the message text when the text is just their link. */
export function replacesLink(layout: EmbedLayout): boolean {
  return layout.kind === "image" || layout.kind === "gifv" || layout.kind === "video";
}

/** "Today at 3:41 PM", "Yesterday at 9:02 AM", or "10/26/2022", for a card's footer. */
export function footerTime(iso: string, now: Date = new Date(), locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const clock = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(date)) / 86_400_000);
  if (days === 0) return `Today at ${clock}`;
  if (days === 1) return `Yesterday at ${clock}`;
  return new Intl.DateTimeFormat(locale, { dateStyle: "short" }).format(date);
}

/** Text with its http(s) links split out, for descriptions. */
export function linkify(text: string): ({ text: string } | { href: string; text: string })[] {
  const parts: ({ text: string } | { href: string; text: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>]+[^\s<>.,:;!?"')\]]/g)) {
    const href = safeHref(match[0]);
    if (!href) continue;
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    parts.push({ href, text: match[0] });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
