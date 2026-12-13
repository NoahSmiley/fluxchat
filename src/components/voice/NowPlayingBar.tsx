import { useShallow } from "zustand/react/shallow";
import { Pause, Play, SkipForward, Volume1, VolumeX } from "lucide-react";
import { useMusicStore } from "@/stores/music/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useNowPlaying } from "@/components/music/useNowPlaying.js";
import { artAt, musicCredits, sentence } from "@/components/music/format.js";
import { IconButton, Slider, Spinner } from "@/components/ui/index.js";
import { ProgressLine, progressKey, TimeLeft } from "./NowPlayingProgress.js";

/**
 * The room's current track under the call grid: whether it plays or is paused (the cover holds a
 * pause mark, and the button offers the other), who queued it and who last started, paused or
 * resumed it, how much is left (a line along its foot and a few words), play and pause, skip, and
 * the music volume. The cover and title open the music tab.
 */
export function NowPlayingBar({ onOpen }: { onOpen: () => void }) {
  const { nextTrack, volume, setVolume, play, pause, skip } = useMusicStore(useShallow((s) => ({
    nextTrack: s.room?.queue[0],
    volume: s.volume,
    setVolume: s.setVolume,
    play: s.play,
    pause: s.pause,
    skip: s.skip,
  })));
  const me = useAuthStore((s) => s.user?.id);
  const current = useNowPlaying();
  if (!current) return null;
  const { entry, loading } = current;
  const paused = current.startedAt === null && !loading;
  const muted = volume === 0;
  const credits = musicCredits(current, me, true);
  const said = paused ? "Paused" : loading ? "Getting it ready" : "Now playing";

  return (
    <section className="call-strip" data-state={paused ? "paused" : loading ? "loading" : "playing"} aria-label="Now playing">
      <button type="button" className="call-strip-open" onClick={onOpen} aria-label={`${said}: ${entry.title} by ${entry.artist}. Open music`}>
        <span className="call-strip-cover">
          {entry.art
            ? <img src={artAt(entry.art, 40)} alt="" className="call-strip-art" />
            : <span className="call-strip-art" />}
          {paused && <span className="call-strip-mark" aria-hidden="true"><Pause /></span>}
          {loading && <span className="call-strip-mark" aria-hidden="true"><Spinner size={14} /></span>}
        </span>
        <span className="call-strip-text">
          <span className="call-strip-title">{entry.title}</span>
          <span className="call-strip-meta">{entry.artist}</span>
        </span>
      </button>
      <span className="call-strip-credits" title={sentence(musicCredits(current, me))}>
        {credits.map((part) => <span key={part} className="call-strip-credit">{sentence([part])}</span>)}
      </span>
      <TimeLeft current={current} />
      <div className="call-strip-controls">
        <IconButton
          size="sm"
          label={paused ? "Play" : "Pause"}
          icon={paused ? <Play /> : <Pause />}
          disabled={loading}
          onClick={() => void (paused ? play() : pause())}
        />
        <IconButton
          size="sm"
          label={nextTrack ? `Skip to ${nextTrack.title}` : "Skip"}
          icon={<SkipForward />}
          onClick={() => void skip()}
        />
        <span className="call-strip-divider" aria-hidden="true" />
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
      <ProgressLine key={progressKey(current)} current={current} />
    </section>
  );
}
