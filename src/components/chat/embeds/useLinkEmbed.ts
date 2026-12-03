import { useEffect, useState } from "react";
import type { Embed } from "@/types/shared.js";
import { getLinkPreview } from "@/lib/api/index.js";

/**
 * Embeds fetched per link, for messages the server hasn't unfurled (DMs, which it can't read;
 * channel messages from before embeds, or whose embeds are still on the way). Kept for the
 * session; requests for the same link share one fetch.
 */
const cache = new Map<string, Embed | null>();
const pending = new Map<string, Promise<Embed | null>>();

/** Seeds the embed for a link so it shows without a fetch (the dev fixture). */
export function primeEmbed(url: string, embed: Embed | null) {
  cache.set(url, embed);
}

function load(url: string): Promise<Embed | null> {
  let request = pending.get(url);
  if (!request) {
    request = getLinkPreview(url).then((embed) => {
      cache.set(url, embed);
      pending.delete(url);
      return embed;
    });
    pending.set(url, request);
  }
  return request;
}

/** The embed for `url`: undefined while loading, null when it shows nothing. Off when `skip`. */
export function useLinkEmbed(url: string, skip: boolean): Embed | null | undefined {
  const [embed, setEmbed] = useState<{ url: string; value: Embed | null } | null>(
    () => (cache.has(url) ? { url, value: cache.get(url) ?? null } : null),
  );
  const known = cache.has(url);

  useEffect(() => {
    if (skip || known) return;
    let cancelled = false;
    load(url).then((value) => {
      if (!cancelled) setEmbed({ url, value });
    });
    return () => {
      cancelled = true;
    };
  }, [url, skip, known]);

  if (skip) return undefined;
  if (cache.has(url)) return cache.get(url) ?? null;
  return embed?.url === url ? embed.value : undefined;
}
