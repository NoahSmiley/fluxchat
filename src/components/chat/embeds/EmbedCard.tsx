import { useState, type CSSProperties } from "react";
import { Play } from "lucide-react";
import type { EmbedMedia } from "@/types/shared.js";
import { Button } from "@/components/ui/index.js";
import { openImage } from "../ImageViewer.js";
import { EmbedVideo, SizedImage } from "./EmbedMedia.js";
import { OverlayButton, PlayerFrame, VideoPlayer } from "./EmbedPlayer.js";
import {
  CARD_MEDIA, GALLERY, THUMBNAIL, coverWidth, fit, footerTime, galleryAreas, galleryCell, imageSrc, linkify, safeHref,
  viewerSrc, type CardLayout,
} from "./layout.js";

export function viewImage(media: EmbedMedia, alt: string) {
  openImage({ src: viewerSrc(media), original: media.url, width: media.width, height: media.height, alt });
}

function Link({ href, className, children }: { href?: string; className?: string; children: React.ReactNode }) {
  const safe = safeHref(href);
  if (!safe) return <span className={className}>{children}</span>;
  return <a className={className} href={safe} target="_blank" rel="noopener noreferrer">{children}</a>;
}

/** Icons are 20 px (16 for the site and the footer). */
const ICON = { width: 20, height: 20 };

/** A small round icon (author, site, footer); gone if it can't load. */
function Icon({ media }: { media?: EmbedMedia }) {
  const [failed, setFailed] = useState(false);
  if (!media || failed) return null;
  return (
    <img
      className="embed-icon"
      src={imageSrc(media, coverWidth(media, ICON))}
      alt=""
      width={20}
      height={20}
      loading="lazy"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

function Description({ text, lines }: { text: string; lines: number }) {
  return (
    <p className="embed-description" style={{ "--embed-lines": lines } as CSSProperties}>
      {linkify(text).map((part, i) => ("href" in part
        ? <a key={i} href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a>
        : <span key={i}>{part.text}</span>))}
    </p>
  );
}

function Gallery({ images, alt }: { images: EmbedMedia[]; alt: string }) {
  if (images.length === 1) {
    const [image] = images;
    return (
      <SizedImage
        className="embed-image"
        media={image}
        size={fit(image.width, image.height, CARD_MEDIA)}
        alt={alt}
        hideOnError
        onOpen={() => viewImage(image, alt)}
      />
    );
  }
  const areas = galleryAreas(images.length);
  return (
    <div className="embed-gallery" style={{ width: GALLERY.width, aspectRatio: `${GALLERY.width} / ${GALLERY.height}` }}>
      {images.map((image, i) => (
        <button
          key={image.id}
          type="button"
          className="embed-gallery-cell"
          style={{ gridArea: areas[i] }}
          aria-label={`Open image ${i + 1} of ${images.length}`}
          onClick={() => viewImage(image, alt)}
        >
          <img
            src={imageSrc(image, coverWidth(image, galleryCell(images.length, i)))}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
          />
        </button>
      ))}
    </div>
  );
}

/**
 * A link's card: an edge in the site's color; provider, author, title and description; a small
 * thumbnail beside them or large media under them; fields; a footer with the time.
 */
export function EmbedCard({ layout }: { layout: CardLayout }) {
  const { embed, thumbnail, images, video, player, fields } = layout;
  const [playing, setPlaying] = useState(false);
  const label = embed.title ?? embed.provider?.name ?? "Link preview";
  const thumbSize = thumbnail ? fit(thumbnail.width, thumbnail.height, THUMBNAIL) : null;
  const strip = player?.style === "strip" ? player : undefined;
  const time = embed.timestamp ? footerTime(embed.timestamp) : "";

  return (
    <article
      className="embed"
      data-thumbnail={thumbnail ? "" : undefined}
      data-color={layout.color ? "" : undefined}
      style={layout.color ? ({ "--embed-color": layout.color } as CSSProperties) : undefined}
      aria-label={label}
    >
      <div className="embed-text">
        {embed.provider && (
          <Link className="embed-provider" href={embed.provider.url}>
            <Icon media={embed.provider.icon} />
            {embed.provider.name}
          </Link>
        )}
        {embed.author && embed.author.name !== embed.provider?.name && (
          <div className="embed-author">
            <Icon media={embed.author.icon} />
            <Link className="embed-author-name" href={embed.author.url}>{embed.author.name}</Link>
          </div>
        )}
        {embed.title && <Link className="embed-title" href={layout.titleHref}>{embed.title}</Link>}
        {embed.description && <Description text={embed.description} lines={layout.descriptionLines} />}
        {fields.length > 0 && (
          <div className="embed-fields">
            {fields.map((row, r) => (
              <div key={r} className="embed-field-row">
                {row.map((field, i) => (
                  <div key={i} className="embed-field">
                    <div className="embed-field-name">{field.name}</div>
                    <div className="embed-field-value">{field.value}</div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {thumbnail && thumbSize && !(strip && playing) && (
        <div className="embed-thumbnail">
          <SizedImage
            media={thumbnail}
            size={thumbSize}
            alt=""
            hideOnError
            onOpen={strip ? undefined : () => viewImage(thumbnail, label)}
          />
          {strip && (
            <span className="embed-thumbnail-play">
              <OverlayButton label="Play" onClick={() => setPlaying(true)}><Play aria-hidden="true" /></OverlayButton>
            </span>
          )}
        </div>
      )}

      {(images.length > 0 || video || player?.style === "frame" || (strip && (playing || !thumbnail))) && (
        <div className="embed-media-area">
          {images.length > 0 && <Gallery images={images} alt={label} />}
          {video && (
            <EmbedVideo
              media={video}
              size={fit(video.width, video.height, CARD_MEDIA, { width: 16, height: 9 })}
            />
          )}
          {player?.style === "frame" && (
            <VideoPlayer player={player.player} poster={player.poster} size={player.size} title={label} url={layout.href} />
          )}
          {strip && playing && <PlayerFrame player={strip.player} size={strip.size} title={label} autoplay />}
          {strip && !playing && !thumbnail && (
            <Button variant="secondary" size="sm" icon={<Play />} onClick={() => setPlaying(true)}>
              Play on {embed.provider?.name ?? "the site"}
            </Button>
          )}
        </div>
      )}

      {(embed.footer || time) && (
        <div className="embed-footer">
          <Icon media={embed.footer?.icon} />
          <span>
            {embed.footer?.text}
            {embed.footer && time && <span className="embed-footer-dot" aria-hidden="true">·</span>}
            {time && <time dateTime={embed.timestamp}>{time}</time>}
          </span>
        </div>
      )}
    </article>
  );
}
