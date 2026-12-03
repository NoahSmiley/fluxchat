import { useShallow } from "zustand/react/shallow";
import { Play, X } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { IconButton } from "@/components/ui/index.js";
import { SpotifyIcon, YouTubeIcon } from "./SourceIcons.js";

export function MusicQueue({ hasTrack }: { hasTrack: boolean }) {
  const { queue, play, removeFromQueue } = useSpotifyStore(useShallow((s) => ({
    queue: s.queue,
    play: s.play,
    removeFromQueue: s.removeFromQueue,
  })));

  return (
    <section className="music-queue" aria-labelledby="music-queue-title">
      <h3 id="music-queue-title" className="music-section-label type-2xs">
        Up next <span className="music-queue-count">{queue.length}</span>
      </h3>
      {queue.length === 0 ? (
        <p className="music-queue-empty">
          {hasTrack ? "Nothing queued. Search to add tracks." : "Tracks you add appear here."}
        </p>
      ) : (
        <ol className="music-list">
          {queue.map((item, i) => (
            <li key={item.id} className="music-row">
              {item.trackImageUrl
                ? <img src={item.trackImageUrl} alt="" className="music-row-art" crossOrigin="anonymous" />
                : <span className="music-row-art" />}
              <div className="music-row-info">
                <span className="music-row-name">{item.trackName}</span>
                <span className="music-row-detail">
                  <span className="music-row-source" title={item.source === "youtube" ? "YouTube" : "Spotify"}>
                    {item.source === "youtube" ? <YouTubeIcon size={11} /> : <SpotifyIcon size={11} />}
                  </span>
                  {item.trackArtist}
                </span>
              </div>
              <div className="music-row-actions">
                {i === 0 && (
                  <IconButton size="sm" label={`Play ${item.trackName} now`} icon={<Play />} onClick={() => play(item.trackUri, item.source)} />
                )}
                <IconButton size="sm" label={`Remove ${item.trackName}`} icon={<X />} onClick={() => removeFromQueue(item.id)} />
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
