import { memo, useMemo } from "react";
import { X } from "lucide-react";
import type { Embed } from "@/types/shared.js";
import { IconButton } from "@/components/ui/index.js";
import { EmbedCard, viewImage } from "./EmbedCard.js";
import { EmbedVideo, SizedImage } from "./EmbedMedia.js";
import { layoutEmbed, replacesLink, type EmbedLayout } from "./layout.js";
import { useLinkEmbed } from "./useLinkEmbed.js";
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

export interface MessageEmbedsProps {
  /** The message's links that get embeds (lib/links.ts). */
  links: string[];
  /** The server's embeds for the message, once unfurled. Until then each link is asked for. */
  embeds?: Embed[];
  suppressed?: boolean;
  /** Search results: a linked image is a thumbnail. */
  compact?: boolean;
  /** The author's remove control; Shift skips the confirmation. */
  onRemove?: (skipConfirm: boolean) => void;
}

/** A message's embeds, in link order: cards, images, GIFs, videos and players. */
export const MessageEmbeds = memo(function MessageEmbeds({ links, embeds, suppressed, compact = false, onRemove }: MessageEmbedsProps) {
  const layouts = useMemo(() => (embeds ?? []).map(layoutEmbed).filter((l): l is EmbedLayout => l !== null), [embeds]);
  if (suppressed || (embeds ? layouts : links).length === 0) return null;
  return (
    <div className="msg-embeds">
      {embeds
        ? layouts.map((layout, i) => <Slot key={`${layout.embed.url}-${i}`} layout={layout} compact={compact} onRemove={onRemove} />)
        : links.map((url) => <FetchedEmbed key={url} url={url} compact={compact} onRemove={onRemove} />)}
    </div>
  );
});
