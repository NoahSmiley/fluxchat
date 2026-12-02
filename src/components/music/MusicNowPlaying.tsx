import { useState, useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { Play, Pause, SkipForward, Volume2, VolumeX } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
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
 * report while playing.
 */
function useInterpolatedPosition(position: number, duration: number, paused: boolean) {
  const [displayed, setDisplayed] = useState(position);
  const lastReport = useRef({ position, at: Date.now() });

  useEffect(() => {
    lastReport.current = { position, at: Date.now() };
    setDisplayed(position);
  }, [position]);

  useEffect(() => {
    if (paused || duration <= 0) return;
    const timer = setInterval(() => {
      const { position: reported, at } = lastReport.current;
      setDisplayed(Math.min(reported + Date.now() - at, duration));
    }, 250);
    return () => clearInterval(timer);
  }, [paused, duration]);

  const jumpTo = (ms: number) => {
    lastReport.current = { position: ms, at: Date.now() };
    setDisplayed(ms);
  };
  return [displayed, jumpTo] as const;
}

function PlaybackButtons({ paused }: { paused: boolean }) {
  const { play, pause, skip } = useSpotifyStore(useShallow((s) => ({ play: s.play, pause: s.pause, skip: s.skip })));
  return (
    <div className="music-control-buttons">
      {paused ? (
        <button className="music-control-btn" onClick={() => play()} title="Resume">
          <Play size={18} />
        </button>
      ) : (
        <button className="music-control-btn" onClick={() => pause()} title="Pause">
          <Pause size={18} />
        </button>
      )}
      <button className="music-control-btn" onClick={() => skip()} title="Skip">
        <SkipForward size={18} />
      </button>
    </div>
  );
}

export function MusicNowPlaying({ track, vibeMode }: { track: NowPlaying; vibeMode: boolean }) {
  const { paused, position, duration } = usePlaybackPosition(track.source);
  const [displayed, jumpTo] = useInterpolatedPosition(position, duration, paused);
  const { volume, setVolume, seek } = useSpotifyStore(useShallow((s) => ({ volume: s.volume, setVolume: s.setVolume, seek: s.seek })));

  function handleSeek(e: React.MouseEvent<HTMLDivElement>) {
    if (duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const target = Math.round(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * duration);
    jumpTo(target);
    seek(target);
  }

  const trackInfo = (
    <div className="music-track-info">
      <span className="music-track-name">{track.name}</span>
      <span className="music-track-artist">{track.artist}</span>
    </div>
  );

  if (vibeMode) {
    return (
      <>
        <div className="music-now-playing vibe-overlay">{trackInfo}</div>
        <div className="music-controls vibe-overlay-controls">
          <PlaybackButtons paused={paused} />
        </div>
      </>
    );
  }

  return (
    <div className="music-now-playing">
      {track.albumArtUrl && (
        <div className={`music-vinyl ${paused ? "paused" : "spinning"}`}>
          <div className="music-vinyl-grooves" />
          <img src={track.albumArtUrl} alt="" className="music-album-art" crossOrigin="anonymous" />
          <div className="music-vinyl-center" />
        </div>
      )}
      {trackInfo}

      <div className="music-progress-row">
        <span className="music-progress-time">{formatTime(displayed)}</span>
        <div className="music-progress-bar" onClick={handleSeek}>
          <div className="music-progress-fill" style={{ width: `${duration > 0 ? (displayed / duration) * 100 : 0}%` }} />
        </div>
        <span className="music-progress-time">{formatTime(duration)}</span>
      </div>

      <div className="music-controls">
        <PlaybackButtons paused={paused} />
        <div className="music-volume">
          <button className="music-volume-btn" onClick={() => setVolume(volume > 0 ? 0 : 0.5)} title={volume === 0 ? "Unmute" : "Mute"}>
            {volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
          </button>
          {/* Perceived loudness is roughly quadratic, so the slider maps to volume squared. */}
          <input
            type="range"
            min="0"
            max="100"
            value={Math.round(Math.sqrt(volume) * 100)}
            onChange={(e) => {
              const linear = parseInt(e.target.value) / 100;
              setVolume(linear * linear);
            }}
            className="volume-slider"
            title={`Volume: ${Math.round(volume * 100)}%`}
          />
        </div>
      </div>
    </div>
  );
}
