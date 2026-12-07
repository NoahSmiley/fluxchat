import { memo, useMemo } from "react";
import { X } from "lucide-react";
import type { Embed } from "@/types/shared.js";
import { IconButton } from "@/components/ui/index.js";
import { EmbedCard, viewImage } from "./EmbedCard.js";
import { EmbedVideo, SizedImage } from "./EmbedMedia.js";
import { layoutEmbed, replacesLink, type EmbedLayout } from "./layout.js";
import { playerEmbed } from "./players.js";
import { useLinkEmbed } from "./useLinkEmbed.js";
import { useGifStore } from "@/stores/gifs.js";
import { DmGif } from "../gifs/DmGif.js";
import "./embeds.css";

/** A linked image in search results: a thumbnail, as photos are there. */
const SEARCH_THUMB = { width: 64, height: 64 } as const;

function EmbedView({ layout, compact }: { layout: EmbedLayout; compact: boolean }) {
  switch (layout.kind) {
    case "image":
      return (
        <SizedImage
          className="embed-bare"
          media={layout.media}
          size={compact ? SEARCH_THUMB : layout.size}
          alt="Image"
          onOpen={() => viewImage(layout.media, "Image")}
        />
      );
    case "gifv":
      return <EmbedVideo className="embed-bare" media={layout.media} size={layout.size} gif label={layout.embed.title ?? "GIF"} />;
    case "video":
      return <EmbedVideo className="embed-bare" media={layout.media} size={layout.size} />;
    case "card":
      return <EmbedCard layout={layout} />;
  }
}

/** One embed, with the author's remove control. */
function Slot({ layout, compact, onRemove }: { layout: EmbedLayout; compact: boolean; onRemove?: (skipConfirm: boolean) => void }) {
  return (
    <div className="embed-slot" data-stands-in={replacesLink(layout) || undefined}>
      <EmbedView layout={layout} compact={compact} />
      {onRemove && (
        <IconButton
          className="embed-remove"
          label="Remove embeds"
          icon={<X />}
          size="sm"
          tooltipSide="top"
          onClick={(e) => onRemove(e.shiftKey)}
        />
      )}
    </div>
  );
}

/** A link the server hasn't unfurled for this message: asks for it. */
function FetchedEmbed({ url, compact, onRemove }: { url: string; compact: boolean; onRemove?: (skipConfirm: boolean) => void }) {
  const embed = useLinkEmbed(url);
  const layout = useMemo(() => (embed ? layoutEmbed(embed) : null), [embed]);
  return layout ? <Slot layout={layout} compact={compact} onRemove={onRemove} /> : null;
}

const laidOut = (layout: EmbedLayout | null): layout is EmbedLayout => layout !== null;

/** The players built here for a message's links (players.ts); other links get none. */
function playerLayouts(links: string[]): EmbedLayout[] {
  return links.map((url) => {
    const embed = playerEmbed(url);
    return embed ? layoutEmbed(embed) : null;
  }).filter(laidOut);
}

export interface MessageEmbedsProps {
  /** The message's links that get embeds (lib/links.ts). */
  links: string[];
  /** The server's embeds for the message, once unfurled. */
  embeds?: Embed[];
  /**
   * Ask the server about each link it hasn't unfurled yet: for channel messages, which it reads
   * anyway. Without it (DMs, which it can't read) no link reaches the server: YouTube, Vimeo,
   * SoundCloud and Spotify links get their players, built here, and other links nothing
   * (docs/E2EE.md, "Links and search").
   */
  serverPreviews?: boolean;
  suppressed?: boolean;
  /** Search results: a linked image is a thumbnail. */
  compact?: boolean;
  /** A DM's: a GIF's link gets a tile that loads nothing until Show (gifs/DmGif.tsx). */
  dm?: boolean;
  /** The author's remove control; Shift skips the confirmation. */
  onRemove?: (skipConfirm: boolean) => void;
}

/** A message's embeds, in link order: cards, images, GIFs, videos and players. */
export const MessageEmbeds = memo(function MessageEmbeds({
  links, embeds, serverPreviews = false, suppressed, compact = false, dm = false, onRemove,
}: MessageEmbedsProps) {
  // Laid out here: the server's embeds, or players built from the links. Null: each link is asked for.
  const layouts = useMemo(() => {
    if (embeds) return embeds.map(layoutEmbed).filter(laidOut);
    return serverPreviews ? null : playerLayouts(links);
  }, [embeds, links, serverPreviews]);
  const gifPrefix = useGifStore((s) => s.status?.shareUrl);
  const dmGifs = dm && gifPrefix ? links.filter((url) => url.startsWith(gifPrefix)) : [];
  if (suppressed || ((layouts ?? links).length === 0 && dmGifs.length === 0)) return null;
  return (
    <div className="msg-embeds">
      {layouts
        ? layouts.map((layout, i) => <Slot key={`${layout.embed.url}-${i}`} layout={layout} compact={compact} onRemove={onRemove} />)
        : links.map((url) => <FetchedEmbed key={url} url={url} compact={compact} onRemove={onRemove} />)}
      {gifPrefix && dmGifs.map((url) => (
        <div key={url} className="embed-slot" data-stands-in="">
          <DmGif url={url} prefix={gifPrefix} />
        </div>
      ))}
    </div>
  );
});
