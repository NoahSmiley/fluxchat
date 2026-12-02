import { useState, useRef, useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { Music, LogOut } from "lucide-react";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { MusicVisualizer } from "./MusicVisualizer.js";
import { MusicNowPlaying } from "./MusicNowPlaying.js";
import { MusicSearch } from "./MusicSearch.js";
import { MusicQueue } from "./MusicQueue.js";
import { useNowPlaying } from "./useNowPlaying.js";

const KONAMI = ["ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowRight", "ArrowLeft", "ArrowRight"];

/** The Konami code toggles the shader visualizer ("vibe mode"). */
function useVibeMode() {
  const [vibeMode, setVibeMode] = useState(false);
  const keys = useRef<string[]>([]);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      keys.current = [...keys.current, e.key].slice(-KONAMI.length);
      if (keys.current.length === KONAMI.length && keys.current.every((k, i) => k === KONAMI[i])) {
        setVibeMode((on) => !on);
        keys.current = [];
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return [vibeMode, setVibeMode] as const;
}

export function MusicPanel({ voiceChannelId }: { voiceChannelId: string }) {
  const { linked, session, isHost, startSession, endSession, spotifyPaused } = useSpotifyStore(useShallow((s) => ({
    linked: !!s.account?.linked,
    session: s.session,
    isHost: s.isHost,
    startSession: s.startSession,
    endSession: s.endSession,
    spotifyPaused: s.playerState?.paused ?? true,
  })));
  const youtubePaused = useYouTubeStore((s) => s.youtubePaused);
  const track = useNowPlaying();
  const [vibeMode, setVibeMode] = useVibeMode();

  if (!linked) {
    return (
      <div className="music-panel">
        <div className="music-panel-empty">
          <Music size={48} />
          <p>Link your Spotify account in Settings to start a jam session.</p>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="music-panel">
        <div className="music-panel-empty">
          <Music size={48} />
          <h3>Jam Session</h3>
          <p>Start a jam session to play music with everyone in this voice channel.</p>
          <button className="btn-spotify" onClick={() => startSession(voiceChannelId)}>
            Start Jam
          </button>
        </div>
      </div>
    );
  }

  const albumArtUrl = track?.albumArtUrl;
  return (
    <div className={`music-panel ${vibeMode ? "vibe-mode" : ""} ${albumArtUrl && !vibeMode ? "has-backdrop" : ""}`}>
      {vibeMode && track && (
        <MusicVisualizer isPaused={track.source === "youtube" ? youtubePaused : spotifyPaused} onClose={() => setVibeMode(false)} />
      )}

      {albumArtUrl && !vibeMode && (
        <div className="music-backdrop">
          <img src={albumArtUrl} alt="" crossOrigin="anonymous" />
        </div>
      )}

      {track ? (
        <>
          <MusicNowPlaying track={track} vibeMode={vibeMode} />
          <MusicSearch />
        </>
      ) : (
        <div className="music-empty-session">
          <div className="music-empty-hero">
            <div className="music-empty-vinyl">
              <div className="music-empty-vinyl-grooves" />
              <div className="music-empty-vinyl-label">
                <Music size={24} />
              </div>
              <div className="music-vinyl-center" />
            </div>
            <div className="music-empty-text">
              <h3>Jam session is live</h3>
              <p>Search for a track to get the party started</p>
            </div>
          </div>
          <MusicSearch />
        </div>
      )}

      <MusicQueue hasTrack={!!track} />

      {isHost && (
        <button className="music-end-session" onClick={endSession}>
          <LogOut size={14} /> End Jam
        </button>
      )}
    </div>
  );
}
