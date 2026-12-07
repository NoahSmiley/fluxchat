import { useShallow } from "zustand/react/shallow";
import { Volume1, VolumeX } from "lucide-react";
import { useMusicStore } from "@/stores/music/index.js";
import { useNowPlaying } from "@/components/music/useNowPlaying.js";
import { artAt } from "@/components/music/format.js";
import { IconButton, Slider } from "@/components/ui/index.js";

/** The room's current track under the call grid, with the music volume. Opens the music tab. */
export function NowPlayingBar({ onOpen }: { onOpen: () => void }) {
  const { nextTrack, volume, setVolume } = useMusicStore(useShallow((s) => ({
    nextTrack: s.room?.queue[0],
    volume: s.volume,
    setVolume: s.setVolume,
  })));
  const current = useNowPlaying();
  if (!current) return null;
  const { entry } = current;
  const muted = volume === 0;

  return (
    <section className="call-strip" aria-label="Now playing">
      <button type="button" className="call-strip-open" onClick={onOpen} aria-label={`Now playing: ${entry.title} by ${entry.artist}. Open music`}>
        {entry.art
          ? <img src={artAt(entry.art, 40)} alt="" className="call-strip-art" />
          : <span className="call-strip-art" />}
        <span className="call-strip-text">
          <span className="call-strip-title">{entry.title}</span>
          <span className="call-strip-meta">{entry.artist}</span>
        </span>
      </button>
      {nextTrack && <span className="call-strip-next" title={`Next: ${nextTrack.title}`}>Next: {nextTrack.title}</span>}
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
          value={Math.round(Math.sqrt(volume) * 100)}
          onChange={(v) => setVolume((v / 100) ** 2)}
          formatValue={(v) => `${v}%`}
        />
      </div>
    </section>
  );
}
