import { Music } from "lucide-react";
import { MusicNowPlaying } from "./MusicNowPlaying.js";
import { MusicSearch } from "./MusicSearch.js";
import { MusicQueue } from "./MusicQueue.js";
import { useNowPlaying } from "./useNowPlaying.js";

/** The room's music: what plays for everyone, beside one search and the queue. */
export function MusicPanel() {
  const current = useNowPlaying();

  return (
    <div className="music-panel">
      <div className="music-layout">
        <section className="music-player" aria-label="Now playing">
          {current ? (
            <MusicNowPlaying current={current} />
          ) : (
            <div className="music-idle">
              <span className="music-art music-art-empty" aria-hidden="true"><Music /></span>
              <div className="music-track-info">
                <span className="music-track-name">Nothing playing</span>
                <span className="music-track-artist">Search for a track to play it for everyone here.</span>
              </div>
            </div>
          )}
        </section>
        <div className="music-browse">
          <MusicSearch />
          <MusicQueue hasTrack={!!current} />
        </div>
      </div>
    </div>
  );
}
