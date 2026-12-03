import { useShallow } from "zustand/react/shallow";
import { Volume1, VolumeX } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useNowPlaying } from "@/components/music/useNowPlaying.js";
import { IconButton, Slider } from "@/components/ui/index.js";

/** The jam session's current track under the call grid, with the music volume. Opens the music tab. */
export function NowPlayingBar({ onOpen }: { onOpen: () => void }) {
  const { hasSession, nextTrack, volume, setVolume } = useSpotifyStore(useShallow((s) => ({
    hasSession: !!s.session,
    nextTrack: s.queue[0],
    volume: s.volume,
    setVolume: s.setVolume,
  })));
  const track = useNowPlaying();
  if (!hasSession || !track?.name) return null;
  const muted = volume === 0;

  return (
    <section className="call-strip voice-now-playing" aria-label="Now playing">
      <button type="button" className="call-strip-open" onClick={onOpen} aria-label={`Now playing: ${track.name} by ${track.artist}. Open music`}>
        {track.albumArtUrl
          ? <img src={track.albumArtUrl} alt="" className="call-strip-art" crossOrigin="anonymous" />
          : <span className="call-strip-art" />}
        <span className="call-strip-text">
          <span className="call-strip-title">{track.name}</span>
          <span className="call-strip-meta">{track.artist}</span>
        </span>
      </button>
      {nextTrack && <span className="call-strip-next" title={`Next: ${nextTrack.trackName}`}>Next: {nextTrack.trackName}</span>}
      <div className="call-strip-controls">
        <IconButton
          size="sm"
          label={muted ? "Unmute music" : "Mute music"}
          icon={muted ? <VolumeX /> : <Volume1 />}
          onClick={() => setVolume(muted ? 0.5 : 0)}
        />
        <Slider
          className="call-strip-slider"
          aria-label="Music volume"
          value={Math.round(volume * 100)}
          onChange={(v) => setVolume(v / 100)}
          formatValue={(v) => `${v}%`}
        />
      </div>
    </section>
  );
}
