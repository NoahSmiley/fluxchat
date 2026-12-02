import { useShallow } from "zustand/react/shallow";
import { Play, X } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { SpotifyIcon, YouTubeIcon } from "./SourceIcons.js";

export function MusicQueue({ hasTrack }: { hasTrack: boolean }) {
  const { queue, play, removeFromQueue } = useSpotifyStore(useShallow((s) => ({
    queue: s.queue,
    play: s.play,
    removeFromQueue: s.removeFromQueue,
  })));

  return (
    <div className="music-queue">
      <h4 className="music-queue-title">Queue ({queue.length})</h4>
      {queue.length === 0 ? (
        <p className="music-queue-empty">
          {hasTrack ? "Queue is empty — search to add more tracks" : "Tracks you add will appear here"}
        </p>
      ) : (
        <div className="music-queue-list">
          {queue.map((item, i) => (
            <div key={item.id} className="music-queue-item">
              <span className={`music-queue-source-badge ${item.source === "youtube" ? "youtube" : "spotify"}`}>
                {item.source === "youtube" ? <YouTubeIcon size={12} /> : <SpotifyIcon size={12} />}
              </span>
              {item.trackImageUrl && (
                <img src={item.trackImageUrl} alt="" className="music-queue-item-art" crossOrigin="anonymous" />
              )}
              <div className="music-queue-item-info">
                <span className="music-queue-item-name">{item.trackName}</span>
                <span className="music-queue-item-artist">{item.trackArtist}</span>
              </div>
              {i === 0 && (
                <button className="music-queue-item-play" onClick={() => play(item.trackUri, item.source)} title="Play">
                  <Play size={14} />
                </button>
              )}
              <button className="music-queue-item-remove" onClick={() => removeFromQueue(item.id)} title="Remove">
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
