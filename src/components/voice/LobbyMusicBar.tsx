import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import { LOBBY_DEFAULT_VOLUME } from "@/stores/voice/lobby.js";
import { Music, X, Volume1, VolumeX } from "lucide-react";

/** Controls for the waiting-room music, shown while it plays. */
export function LobbyMusicBar() {
  const { lobbyMusicPlaying, lobbyMusicVolume, setLobbyMusicVolume, stopLobbyMusicAction } = useVoiceStore(useShallow((s) => ({
    lobbyMusicPlaying: s.lobbyMusicPlaying, lobbyMusicVolume: s.lobbyMusicVolume,
    setLobbyMusicVolume: s.setLobbyMusicVolume, stopLobbyMusicAction: s.stopLobbyMusicAction,
  })));

  if (!lobbyMusicPlaying) return null;

  return (
    <div className="lobby-music-bar">
      <div className="lobby-music-info">
        <Music size={16} className="lobby-music-icon" />
        <span className="lobby-music-label">Waiting Room Music</span>
      </div>
      <div className="lobby-music-controls">
        <button
          className="lobby-music-mute-btn"
          onClick={() => setLobbyMusicVolume(lobbyMusicVolume > 0 ? 0 : LOBBY_DEFAULT_VOLUME)}
          title={lobbyMusicVolume === 0 ? "Unmute" : "Mute"}
        >
          {lobbyMusicVolume === 0 ? <VolumeX size={16} /> : <Volume1 size={16} />}
        </button>
        <input
          type="range"
          min="0"
          max="50"
          value={Math.round(lobbyMusicVolume * 100)}
          onChange={(e) => setLobbyMusicVolume(parseInt(e.target.value) / 100)}
          className="volume-slider lobby-music-slider"
          title={`Volume: ${Math.round(lobbyMusicVolume * 100)}%`}
        />
        <button
          className="lobby-music-stop-btn"
          onClick={stopLobbyMusicAction}
          title="Dismiss"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
