import { useState } from "react";
import { ExternalLink, Play } from "lucide-react";
import type { EmbedMedia, EmbedPlayer as Player } from "@/types/shared.js";
import { Tooltip } from "@/components/ui/index.js";
import { openExternal } from "@/lib/tauri.js";
import { coverWidth, imageSrc, type Size } from "./layout.js";

/** The provider's player. Loaded only when asked for: nothing reaches the provider before then. */
export function PlayerFrame({ player, size, title, autoplay }: { player: Player; size: Size; title: string; autoplay?: boolean }) {
  return (
    <iframe
      className="embed-player-frame"
      src={player.src}
      title={title}
      width={size.width}
      height={size.height}
      style={{ width: size.width, aspectRatio: `${size.width} / ${size.height}` }}
      allow={`${autoplay ? "autoplay; " : ""}encrypted-media; picture-in-picture; fullscreen; clipboard-write`}
      allowFullScreen
      referrerPolicy="strict-origin-when-cross-origin"
      sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"
    />
  );
}

/** A round control over media: play, or open in the browser. */
export function OverlayButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip content={label}>
      <button
        type="button"
        className="embed-overlay-button"
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * A video player (YouTube, Vimeo) as Discord does it: the video's still with Play, which swaps in
 * the provider's player, playing, and Open in browser.
 */
export function VideoPlayer({ player, poster, size, title, url }: {
  player: Player;
  poster?: EmbedMedia;
  size: Size;
  title: string;
  url: string;
}) {
  const [playing, setPlaying] = useState(false);
  if (playing) return <PlayerFrame player={player} size={size} title={title} autoplay />;
  return (
    <div
      className="embed-poster"
      style={{ width: size.width, aspectRatio: `${size.width} / ${size.height}` }}
      onClick={() => setPlaying(true)}
    >
      {poster && (
        <img src={imageSrc(poster, coverWidth(poster, size))} alt="" loading="lazy" decoding="async" draggable={false} />
      )}
      <div className="embed-poster-controls">
        <OverlayButton label="Play" onClick={() => setPlaying(true)}><Play aria-hidden="true" /></OverlayButton>
        <OverlayButton label="Open in browser" onClick={() => openExternal(url)}><ExternalLink aria-hidden="true" /></OverlayButton>
      </div>
    </div>
  );
}
