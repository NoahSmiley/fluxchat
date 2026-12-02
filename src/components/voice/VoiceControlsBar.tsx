import { useShallow } from "zustand/react/shallow";
import { Mic, MicOff, Headphones, HeadphoneOff, PhoneOff, Monitor, MonitorOff } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";

export function VoiceControlsBar() {
  const { isMuted, isDeafened, isScreenSharing, toggleMute, toggleDeafen, toggleScreenShare, leaveVoiceChannel } = useVoiceStore(useShallow((s) => ({
    isMuted: s.isMuted,
    isDeafened: s.isDeafened,
    isScreenSharing: s.isScreenSharing,
    toggleMute: s.toggleMute,
    toggleDeafen: s.toggleDeafen,
    toggleScreenShare: s.toggleScreenShare,
    leaveVoiceChannel: s.leaveVoiceChannel,
  })));

  return (
    <div className="voice-controls-bar">
      <button className={`voice-ctrl-btn ${isMuted ? "active" : ""}`} onClick={toggleMute} title={isMuted ? "Unmute" : "Mute"}>
        {isMuted ? <MicOff size={20} /> : <Mic size={20} />}
      </button>
      <button className={`voice-ctrl-btn ${isDeafened ? "active" : ""}`} onClick={toggleDeafen} title={isDeafened ? "Undeafen" : "Deafen"}>
        {isDeafened ? <HeadphoneOff size={20} /> : <Headphones size={20} />}
      </button>
      <button
        className={`voice-ctrl-btn ${isScreenSharing ? "active" : ""}`}
        onClick={() => toggleScreenShare()}
        title={isScreenSharing ? "Stop Sharing" : "Share Screen"}
      >
        {isScreenSharing ? <MonitorOff size={20} /> : <Monitor size={20} />}
      </button>
      <button className="voice-ctrl-btn disconnect" onClick={leaveVoiceChannel} title="Disconnect">
        <PhoneOff size={20} />
      </button>
    </div>
  );
}
