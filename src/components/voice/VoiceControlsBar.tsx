import { useShallow } from "zustand/react/shallow";
import { Headphones, HeadphoneOff, Mic, MicOff, MonitorOff, MonitorUp, PhoneOff, Settings } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { isNativeVoice } from "@/stores/voice/native.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import { useKeybindsStore, type KeybindAction } from "@/stores/keybinds.js";
import { useUIStore } from "@/stores/ui.js";
import { IconButton } from "@/components/ui/index.js";

/** The bound key for an action, for the tooltip. */
function useKeybind(action: KeybindAction): string | undefined {
  return useKeybindsStore((s) => s.keybinds.find((k) => k.action === action)?.label ?? undefined);
}

/**
 * The call's controls: mic, deafen, screen share and settings, then disconnect. Muted and deafened
 * show in danger, so a cut-off mic or headset is never mistaken for an active one.
 */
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
  const openSettings = useUIStore((s) => s.openSettings);
  const muteKey = useKeybind("toggle-mute");
  const deafenKey = useKeybind("toggle-deafen");
  // The desktop app streams natively: Go Live, with a picker.
  const native = isNativeVoice();
  const startingStream = useGoLiveStore((s) => s.starting);
  const sharing = isScreenSharing || startingStream;
  const shareLabel = native ? (sharing ? "Stop streaming" : "Go live") : (sharing ? "Stop sharing" : "Share your screen");

  return (
    <div className="call-controls">
      <div className="call-controls-tray" role="toolbar" aria-label="Call controls">
        <IconButton
          size="lg"
          label={isMuted ? "Unmute" : "Mute"}
          icon={isMuted ? <MicOff /> : <Mic />}
          pressed={isMuted}
          pressedTone="danger"
          shortcut={muteKey}
          onClick={toggleMute}
        />
        <IconButton
          size="lg"
          label={isDeafened ? "Undeafen" : "Deafen"}
          icon={isDeafened ? <HeadphoneOff /> : <Headphones />}
          pressed={isDeafened}
          pressedTone="danger"
          shortcut={deafenKey}
          onClick={toggleDeafen}
        />
        <IconButton
          size="lg"
          label={shareLabel}
          icon={sharing ? <MonitorOff /> : <MonitorUp />}
          pressed={sharing}
          onClick={() => toggleScreenShare()}
        />
        <IconButton size="lg" label="Settings" icon={<Settings />} onClick={openSettings} />
        <span className="call-controls-divider" aria-hidden="true" />
        <IconButton size="lg" variant="danger" label="Disconnect" icon={<PhoneOff />} onClick={leaveVoiceChannel} />
      </div>
    </div>
  );
}
