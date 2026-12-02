import { useShallow } from "zustand/react/shallow";
import { Volume2 } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";

export function VoiceJoinPrompt({ channelId, channelName }: { channelId: string; channelName: string }) {
  const { connecting, connectionError, joinVoiceChannel } = useVoiceStore(useShallow((s) => ({
    connecting: s.connecting,
    connectionError: s.connectionError,
    joinVoiceChannel: s.joinVoiceChannel,
  })));

  return (
    <>
      {connectionError && <div className="voice-error">{connectionError}</div>}

      {connecting ? (
        <div className="voice-connecting">
          <div className="loading-spinner" />
          <p>Connecting...</p>
        </div>
      ) : (
        <div className="voice-join-prompt">
          <span className="voice-join-icon"><Volume2 size={48} /></span>
          <h2>{channelName}</h2>
          <p>No one is currently in this voice channel.</p>
          <button className="btn-primary voice-join-btn" onClick={() => joinVoiceChannel(channelId)}>
            Join Voice
          </button>
        </div>
      )}
    </>
  );
}
