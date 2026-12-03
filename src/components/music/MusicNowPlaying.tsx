import { useState, useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { Pause, Play, SkipForward, Volume2, VolumeX } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { IconButton, Slider } from "@/components/ui/index.js";
import { SpotifyIcon, YouTubeIcon } from "./SourceIcons.js";
import type { NowPlaying } from "./useNowPlaying.js";

function formatTime(ms: number) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Position and length of the current track, from whichever player has it. */
function usePlaybackPosition(source: NowPlaying["source"]) {
  const spotify = useSpotifyStore(useShallow((s) => ({
    paused: s.playerState?.paused ?? true,
    position: s.playerState?.position ?? 0,
    duration: s.playerState?.duration ?? 0,
  })));
  const youtube = useYouTubeStore(useShallow((s) => ({
    paused: s.youtubePaused,
    position: s.youtubeProgress,
    duration: s.youtubeDuration,
  })));
  return source === "youtube" ? youtube : spotify;
}

/**
 * The Spotify SDK only reports position on state changes, so the bar extrapolates from the last
 * report while playing. A drag holds it until the seek is sent.
 */
function useInterpolatedPosition(position: number, duration: number, paused: boolean, holding: boolean) {
  const [displayed, setDisplayed] = useState(position);
  const lastReport = useRef({ position, at: Date.now() });

  useEffect(() => {
    lastReport.current = { position, at: Date.now() };
    setDisplayed(position);
  }, [position]);

  useEffect(() => {
    if (paused || holding || duration <= 0) return;
    const timer = setInterval(() => {
      const { position: reported, at } = lastReport.current;
      setDisplayed(Math.min(reported + Date.now() - at, duration));
    }, 250);
    return () => clearInterval(timer);
  }, [paused, holding, duration]);

  const jumpTo = (ms: number) => {
    lastReport.current = { position: ms, at: Date.now() };
    setDisplayed(ms);
  };
  return [displayed, jumpTo] as const;
}

export function MusicNowPlaying({ track }: { track: NowPlaying }) {
  const { paused, position, duration } = usePlaybackPosition(track.source);
  const [scrubbing, setScrubbing] = useState(false);
  const [displayed, jumpTo] = useInterpolatedPosition(position, duration, paused, scrubbing);
  const { volume, setVolume, seek, play, pause, skip } = useSpotifyStore(useShallow((s) => ({
    volume: s.volume, setVolume: s.setVolume, seek: s.seek, play: s.play, pause: s.pause, skip: s.skip,
  })));
  const muted = volume === 0;

  return (
    <div className="music-now-playing">
      {track.albumArtUrl
        ? <img src={track.albumArtUrl} alt="" className="music-art" crossOrigin="anonymous" />
        : <span className="music-art music-art-empty" aria-hidden="true" />}

      <div className="music-track-info">
        <span className="music-track-name">{track.name}</span>
        <span className="music-track-artist">{track.artist}</span>
        <span className="music-track-source">
          {track.source === "youtube" ? <YouTubeIcon size={12} /> : <SpotifyIcon size={12} />}
          {track.source === "youtube" ? "YouTube" : "Spotify"}
        </span>
      </div>

      <div className="music-progress">
        <Slider
          aria-label="Position"
          min={0}
          max={Math.max(duration, 1)}
          step={1000}
          value={Math.min(displayed, duration)}
          disabled={duration <= 0}
          formatValue={formatTime}
          onPointerDown={() => setScrubbing(true)}
          onChange={jumpTo}
          onCommit={(ms) => {
            setScrubbing(false);
            jumpTo(ms);
            seek(ms);
          }}
        />
        <div className="music-progress-times">
          <span className="music-progress-time">{formatTime(displayed)}</span>
          <span className="music-progress-time">{formatTime(duration)}</span>
        </div>
      </div>

      <div className="music-controls">
        <div className="music-control-buttons">
          <IconButton
            size="lg"
            variant="secondary"
            label={paused ? "Play" : "Pause"}
            icon={paused ? <Play /> : <Pause />}
            onClick={() => (paused ? play() : pause())}
          />
          <IconButton size="lg" label="Skip" icon={<SkipForward />} onClick={() => skip()} />
        </div>
        <div className="music-volume">
          <IconButton
            size="sm"
            label={muted ? "Unmute music" : "Mute music"}
            icon={muted ? <VolumeX /> : <Volume2 />}
            onClick={() => setVolume(muted ? 0.5 : 0)}
          />
          {/* Perceived loudness is roughly quadratic, so the slider maps to volume squared. */}
          <Slider
            className="music-volume-slider"
            aria-label="Music volume"
            value={Math.round(Math.sqrt(volume) * 100)}
            onChange={(v) => setVolume((v / 100) ** 2)}
            formatValue={(v) => `${v}%`}
          />
        </div>
      </div>
    </div>
  );
}
