import { useLayoutEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { handIn } from "@/lib/glide.js";
import { Headphones, HeadphoneOff, MonitorOff, MonitorUp, PhoneOff, Settings } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import { useKeybindsStore, type KeybindAction } from "@/stores/keybinds.js";
import { useUIStore } from "@/stores/ui.js";
import { IconButton } from "@/components/ui/index.js";
import { MicButton } from "./MicButton.js";

/** The bound key for an action, for the tooltip. */
function useKeybind(action: KeybindAction): string | undefined {
  return useKeybindsStore((s) => s.keybinds.find((k) => k.action === action)?.label ?? undefined);
}

/**
 * The call's controls: mic, deafen, screen share and settings, then disconnect, set apart and red
 * as in the voice panel. Muted and deafened show in danger, so a cut-off mic or headset is never
 * mistaken for an active one.
 */
export function VoiceControlsBar() {
  const { isDeafened, serverMuted, serverDeafened, isScreenSharing, toggleDeafen, toggleScreenShare, leaveVoiceChannel } = useVoiceStore(useShallow((s) => ({
    isDeafened: s.isDeafened,
    serverMuted: s.serverMuted,
    serverDeafened: s.serverDeafened,
    isScreenSharing: s.isScreenSharing,
    toggleDeafen: s.toggleDeafen,
    toggleScreenShare: s.toggleScreenShare,
    leaveVoiceChannel: s.leaveVoiceChannel,
  })));
  const openSettings = useUIStore((s) => s.openSettings);
  const muteKey = useKeybind("toggle-mute");
  const deafenKey = useKeybind("toggle-deafen");
  const startingStream = useGoLiveStore((s) => s.starting);
  const sharing = isScreenSharing || startingStream;
  // Opening the call, the controls rise into the view's foot as the sidebar's voice panel goes
  // (src/lib/glide.ts, HANDOFF): in the same commit, so both start on the same frame.
  const controls = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = controls.current;
    const frame = el?.closest<HTMLElement>(".app-main");
    if (el && frame) handIn(el, frame);
  }, []);

  return (
    <div ref={controls} className="call-controls">
      <div className="call-controls-tray" role="toolbar" aria-label="Call controls">
        <MicButton size="lg" shortcut={muteKey} />
        <IconButton
          size="lg"
          label={serverDeafened ? "Deafened by a moderator" : isDeafened ? "Undeafen" : "Deafen"}
          icon={isDeafened || serverDeafened ? <HeadphoneOff /> : <Headphones />}
          pressed={isDeafened || serverDeafened}
          pressedTone="danger"
          disabled={serverDeafened}
          shortcut={serverDeafened ? undefined : deafenKey}
          onClick={toggleDeafen}
        />
        <IconButton
          size="lg"
          label={sharing ? "Stop streaming" : "Go live"}
          icon={sharing ? <MonitorOff /> : <MonitorUp />}
          pressed={sharing}
          onClick={() => toggleScreenShare()}
        />
        <IconButton size="lg" label="Settings" icon={<Settings />} onClick={openSettings} />
        <span className="call-controls-divider" aria-hidden="true" />
        <IconButton size="lg" label="Disconnect" icon={<PhoneOff />} className="call-leave" onClick={leaveVoiceChannel} />
      </div>
      {(serverMuted || serverDeafened) && (
        <p className="call-controls-note" role="status">
          {serverDeafened ? "A moderator deafened you in this server" : "A moderator muted you in this server"}
        </p>
      )}
    </div>
  );
}
