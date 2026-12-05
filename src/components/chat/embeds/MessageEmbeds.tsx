import { memo, useMemo } from "react";
import { X } from "lucide-react";
import type { Embed } from "@/types/shared.js";
import { IconButton } from "@/components/ui/index.js";
import { openImage } from "../ImageViewer.js";
import { EmbedCard } from "./EmbedCard.js";
import { FileVideo, GifVideo, SizedImage } from "./EmbedMedia.js";
import { layoutEmbed, replacesLink, viewerSrc, type EmbedLayout } from "./layout.js";
import { useLinkEmbed } from "./useLinkEmbed.js";
import "./embeds.css";

function EmbedView({ layout }: { layout: EmbedLayout }) {
  switch (layout.kind) {
    case "image": {
      const { media, size } = layout;
      return (
        <SizedImage
          className="embed-bare"
          media={media}
          size={size}
          alt="Image"
          onOpen={() => openImage({ src: viewerSrc(media), original: media.url, width: media.width, height: media.height, alt: "Image" })}
        />
      );
    }
    case "gifv":
      return <GifVideo className="embed-bare" media={layout.media} size={layout.size} label={layout.embed.title ?? "GIF"} />;
    case "video":
      return <FileVideo className="embed-bare" media={layout.media} size={layout.size} />;
    case "card":
      return <EmbedCard layout={layout} />;
  }
}

/** One embed, with the author's remove control. */
function Slot({ layout, onRemove }: { layout: EmbedLayout; onRemove?: (skipConfirm: boolean) => void }) {
  return (
    <div className="embed-slot" data-bare={replacesLink(layout) || undefined}>
      <EmbedView layout={layout} />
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
function FetchedEmbed({ url, onRemove }: { url: string; onRemove?: (skipConfirm: boolean) => void }) {
  const embed = useLinkEmbed(url, false);
  const layout = useMemo(() => (embed ? layoutEmbed(embed) : null), [embed]);
  return layout ? <Slot layout={layout} onRemove={onRemove} /> : null;
}

export interface MessageEmbedsProps {
  /** The message's links that get embeds (lib/links.ts). */
  links: string[];
  /** The server's embeds for the message, once unfurled. Until then each link is asked for. */
  embeds?: Embed[];
  suppressed?: boolean;
  /** The author's remove control; Shift skips the confirmation. */
  onRemove?: (skipConfirm: boolean) => void;
}

/** A message's embeds, in link order: cards, images, GIFs, videos and players. */
export const MessageEmbeds = memo(function MessageEmbeds({ links, embeds, suppressed, onRemove }: MessageEmbedsProps) {
  const layouts = useMemo(
    () => (embeds ?? []).map(layoutEmbed).filter((l): l is EmbedLayout => l !== null),
    [embeds],
  );
  if (suppressed) return null;
  if (embeds) {
    if (layouts.length === 0) return null;
    return (
      <div className="msg-embeds">
        {layouts.map((layout, i) => <Slot key={`${layout.embed.url}-${i}`} layout={layout} onRemove={onRemove} />)}
      </div>
    );
  }
  if (links.length === 0) return null;
  return (
    <div className="msg-embeds">
      {links.map((url) => <FetchedEmbed key={url} url={url} onRemove={onRemove} />)}
    </div>
  );
});
