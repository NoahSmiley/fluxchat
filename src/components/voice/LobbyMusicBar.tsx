import { useShallow } from "zustand/react/shallow";
import { Music, Volume1, VolumeX, X } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { LOBBY_DEFAULT_VOLUME } from "@/stores/voice/lobby.js";
import { IconButton, Slider } from "@/components/ui/index.js";

/** Controls for the waiting-room music, which plays after a while alone in a room. */
export function LobbyMusicBar() {
  const { lobbyMusicPlaying, lobbyMusicVolume, setLobbyMusicVolume, stopLobbyMusicAction } = useVoiceStore(useShallow((s) => ({
    lobbyMusicPlaying: s.lobbyMusicPlaying, lobbyMusicVolume: s.lobbyMusicVolume,
    setLobbyMusicVolume: s.setLobbyMusicVolume, stopLobbyMusicAction: s.stopLobbyMusicAction,
  })));

  if (!lobbyMusicPlaying) return null;
  const muted = lobbyMusicVolume === 0;

  return (
    <section className="call-strip lobby-music-bar" aria-label="Waiting room music">
      <span className="call-strip-glyph" aria-hidden="true"><Music /></span>
      <div className="call-strip-text">
        <span className="call-strip-title">Waiting room music</span>
        <span className="call-strip-meta">Stops when someone joins</span>
      </div>
      <div className="call-strip-controls">
        <IconButton
          size="sm"
          label={muted ? "Unmute music" : "Mute music"}
          icon={muted ? <VolumeX /> : <Volume1 />}
          onClick={() => setLobbyMusicVolume(muted ? LOBBY_DEFAULT_VOLUME : 0)}
        />
        <Slider
          className="call-strip-slider"
          aria-label="Music volume"
          min={0}
          max={50}
          value={Math.round(lobbyMusicVolume * 100)}
          onChange={(v) => setLobbyMusicVolume(v / 100)}
          formatValue={(v) => `${v}%`}
        />
        <IconButton size="sm" label="Stop music" icon={<X />} onClick={stopLobbyMusicAction} />
      </div>
    </section>
  );
}
