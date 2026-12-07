import type { Sticker } from "@/types/shared.js";
import { findSticker, stickerUrl } from "@/stores/stickers.js";

/**
 * A sticker travels as text, so channels and DMs (which carry sealed text only) share one form: a
 * message whose text, after a reply quote if any, is exactly `<sticker:ID>`. Anything else around
 * the token makes it ordinary text. The server checks the same rule (routes::stickers).
 */

const TOKEN = /^<sticker:([A-Za-z0-9-]{1,64})>$/;

/** The text that sends sticker `id`. */
export function stickerToken(id: string): string {
  return `<sticker:${id}>`;
}

/** The sticker a message's body (its text after any reply quote) is, or null. */
export function stickerIdOf(body: string): string | null {
  return TOKEN.exec(body)?.[1] ?? null;
}

/**
 * "Sticker: wave" for a message that is a sticker, for snippets, reply quotes and notifications
 * ("Sticker" alone when it is no longer in the set, or not loaded); null for anything else. A
 * reply quote is any first line starting with "> ", as the server reads it.
 */
export function stickerLabel(content: string): string | null {
  const newline = content.indexOf("\n");
  const body = newline >= 0 && content.startsWith("> ") ? content.slice(newline + 1) : content;
  const id = stickerIdOf(body);
  if (!id) return null;
  const sticker = findSticker(id);
  return sticker ? `Sticker: ${sticker.name}` : "Sticker";
}

// ── Stickers in DMs ──
//
// A DM must not tell the server which sticker it holds (docs/E2EE.md, "Links and search"). So a DM
// never asks for one sticker's image: the first time a DM view has a sticker to show, every image of
// the set is asked for at once (as the picker's tab does), and only then is it shown; after that
// they come from the browser's cache. Once that has happened, a change to the set loads the new set
// at once too, so a sticker added later is never first asked for when a DM shows it.

/** Each image asked for, by address, kept so the browser keeps it decoded. */
const images = new Map<string, { image: HTMLImageElement; settled: Promise<void>; done: boolean }>();
/** The server whose set a DM needed. */
let keptFor: string | null = null;

function loadImage(url: string): Promise<void> {
  let entry = images.get(url);
  if (!entry) {
    const image = new Image();
    const created: { image: HTMLImageElement; settled: Promise<void>; done: boolean } = { image, settled: Promise.resolve(), done: false };
    created.settled = new Promise<void>((resolve) => {
      image.onload = image.onerror = () => {
        created.done = true;
        resolve();
      };
    });
    image.decoding = "async";
    image.src = url;
    images.set(url, created);
    entry = created;
  }
  return entry.settled;
}

/** Every image of the set has been asked for and has settled. */
export function isSetLoaded(stickers: Sticker[]): boolean {
  return stickers.every((s) => images.get(stickerUrl(s))?.done);
}

/** Asks for every image of the set at once; settles when each has loaded or failed. */
export function loadWholeSet(serverId: string, stickers: Sticker[]): Promise<void> {
  keptFor = serverId;
  return Promise.all(stickers.map((s) => loadImage(stickerUrl(s)))).then(() => {});
}

/** After the set changed: if a DM has needed this server's set, load the new one now. */
export function keepSetLoaded(serverId: string, stickers: Sticker[]): void {
  if (keptFor === serverId) void loadWholeSet(serverId, stickers);
}
