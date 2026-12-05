import { useEffect, useRef, useState, type CSSProperties } from "react";
import { ImageOff } from "lucide-react";
import type { EmbedMedia } from "@/types/shared.js";
import { coverWidth, imageSrc, mediaSrc, type Size } from "./layout.js";

type LoadState = "loading" | "loaded" | "failed";

/** A box of the media's final size that shrinks with a narrow window, keeping its shape. */
function boxStyle(size: Size): CSSProperties {
  return { width: size.width, aspectRatio: `${size.width} / ${size.height}` };
}

function Unavailable({ label }: { label: string }) {
  return (
    <span className="embed-media-failed">
      <ImageOff aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

/**
 * An image at its known size: a quiet tint until it arrives, "Image unavailable" if it can't
 * (or, with `hideOnError`, nothing). With `onOpen` it's a button that opens the viewer.
 */
export function SizedImage({ media, size, alt, className = "", onOpen, hideOnError = false }: {
  media: EmbedMedia;
  size: Size;
  alt: string;
  className?: string;
  onOpen?: () => void;
  hideOnError?: boolean;
}) {
  const [state, setState] = useState<LoadState>("loading");
  if (state === "failed" && hideOnError) return null;
  const content = state === "failed" ? <Unavailable label="Image unavailable" /> : (
    <img
      src={imageSrc(media, coverWidth(media, size))}
      width={size.width}
      height={size.height}
      alt={alt}
      loading="lazy"
      decoding="async"
      draggable={false}
      onLoad={() => setState("loaded")}
      onError={() => setState("failed")}
    />
  );
  const props = { className: `embed-media ${className}`, style: state === "failed" ? undefined : boxStyle(size), "data-state": state };
  if (onOpen && state !== "failed") {
    return <button type="button" {...props} aria-label={alt ? `Open image: ${alt}` : "Open image"} onClick={onOpen}>{content}</button>;
  }
  return <span {...props}>{content}</span>;
}

/** Plays while on screen (and the window allows motion), pauses when scrolled away. */
function useAutoplay(ref: React.RefObject<HTMLVideoElement | null>, enabled: boolean) {
  useEffect(() => {
    const video = ref.current;
    if (!video || !enabled || typeof IntersectionObserver === "undefined") return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) video.play().catch(() => {});
      else video.pause();
    });
    observer.observe(video);
    return () => observer.disconnect();
  }, [ref, enabled]);
}

/**
 * A video file with the browser's controls, its still frame showing until it plays; or, with
 * `gif`, a GIF from Tenor or Giphy: a silent loop that plays while it's on screen (on hover when
 * reduced motion is on), with a small GIF mark.
 */
export function EmbedVideo({ media, size, gif, label, className = "" }: { media: EmbedMedia; size: Size; gif?: boolean; label?: string; className?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<LoadState>("loading");
  useAutoplay(ref, !!gif && state !== "failed");
  const loaded = () => setState("loaded");
  return (
    <span className={`embed-media ${gif ? "embed-gifv" : "embed-file-video"} ${className}`} style={state === "failed" ? undefined : boxStyle(size)} data-state={state}>
      {state === "failed" ? <Unavailable label={gif ? "GIF unavailable" : "Video unavailable"} /> : (
        <video
          ref={ref}
          src={mediaSrc(media)}
          poster={media.poster ? imageSrc(media.poster, coverWidth(media.poster, size)) : undefined}
          width={size.width}
          height={size.height}
          aria-label={label}
          muted={gif}
          loop={gif}
          controls={!gif}
          playsInline
          preload="metadata"
          disablePictureInPicture={gif}
          onLoadedData={gif ? loaded : undefined}
          onLoadedMetadata={gif ? undefined : loaded}
          onError={() => setState("failed")}
          onMouseEnter={gif ? (e) => e.currentTarget.paused && e.currentTarget.play().catch(() => {}) : undefined}
        />
      )}
      {gif && <span className="embed-gifv-mark" aria-hidden="true">GIF</span>}
    </span>
  );
}
