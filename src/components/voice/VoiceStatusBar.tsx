import { useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { Headphones, HeadphoneOff, Lock, Mic, MicOff, PhoneOff } from "lucide-react";
import type { E2EEState } from "@/lib/e2ee/call.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useKeybindsStore, type KeybindAction } from "@/stores/keybinds.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { IconButton, Tooltip } from "@/components/ui/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { ROW_MOTION_MS } from "@/components/sidebar/JoinVoiceHelpers.js";
import { useConnectionQuality, type ConnectionReading } from "@/components/sidebar/useConnectionQuality.js";

const BARS = 3;
const LIT_BARS: Record<ConnectionReading["quality"], number> = { excellent: 3, good: 2, poor: 1, lost: 0, unknown: 0 };

/** Three bars, lit by quality. */
function QualityBars({ quality }: { quality: ConnectionReading["quality"] }) {
  const lit = LIT_BARS[quality];
  return (
    <svg className="voice-panel-bars" width="14" height="12" viewBox="0 0 14 12" aria-hidden="true">
      {Array.from({ length: BARS }, (_, i) => {
        const height = 4 + i * 4;
        return <rect key={i} x={i * 5} y={12 - height} width="3" height={height} rx="1" data-lit={i < lit || undefined} />;
      })}
    </svg>
  );
}

/**
 * The voice panel at the foot of the sidebar: the room you're in, how the connection is doing
 * (latency where it's measured), and mute, deafen and disconnect.
 */
export function VoiceStatusPanel({ roomName, reading, encryption = null, muted, deafened, muteShortcut, deafenShortcut, onOpenRoom, onMute, onDeafen, onDisconnect }: {
  roomName: string;
  reading: ConnectionReading;
  /** The call's end-to-end encryption; a lock shows once it's in place. */
  encryption?: E2EEState | null;
  muted: boolean;
  deafened: boolean;
  muteShortcut?: string;
  deafenShortcut?: string;
  onOpenRoom: () => void;
  onMute: () => void;
  onDeafen: () => void;
  onDisconnect: () => void;
}) {
  return (
    <section className="voice-panel" aria-label="Voice connection">
      <div className="voice-panel-info">
        <Tooltip content={encryption === "encrypted" ? `${reading.detail}. End-to-end encrypted` : reading.detail} side="top" align="start">
          <span className="voice-panel-status" data-quality={reading.quality} data-encryption={encryption ?? undefined} tabIndex={0}>
            <QualityBars quality={reading.quality} />
            <span className="voice-panel-state">
              {reading.reconnecting ? "Reconnecting" : encryption === "failed" ? "Not encrypted" : encryption === "securing" ? "Securing" : "Connected"}
            </span>
            {encryption === "encrypted" && <Lock className="voice-panel-lock" aria-label="End-to-end encrypted" />}
            {reading.latencyMs !== null && (
              <span className="voice-panel-latency tabular-nums">{Math.round(reading.latencyMs)} ms</span>
            )}
          </span>
        </Tooltip>
        <button type="button" className="voice-panel-room" onClick={onOpenRoom}>{roomName}</button>
      </div>
      <div className="voice-panel-controls">
        <IconButton
          label="Mute"
          shortcut={muteShortcut}
          pressed={muted}
          variant="secondary"
          icon={muted ? <MicOff /> : <Mic />}
          onClick={onMute}
        />
        <IconButton
          label="Deafen"
          shortcut={deafenShortcut}
          pressed={deafened}
          variant="secondary"
          icon={deafened ? <HeadphoneOff /> : <Headphones />}
          onClick={onDeafen}
        />
        <IconButton label="Disconnect" variant="danger" icon={<PhoneOff />} className="voice-panel-leave" onClick={onDisconnect} />
      </div>
    </section>
  );
}

const MEASURING: ConnectionReading = { quality: "unknown", latencyMs: null, reconnecting: false, detail: "Measuring the connection" };

/** Room names by id, so the panel keeps its label while the DM view has the channels unloaded. */
const knownRooms = new Map<string, { name: string; serverId: string }>();

function useKeybindLabel(action: KeybindAction) {
  return useKeybindsStore((s) => s.keybinds.find((k) => k.action === action)?.label ?? undefined);
}

function LiveVoicePanel() {
  const { connectedChannelId, isMuted, isDeafened, encryption, leaveVoiceChannel, toggleMute, toggleDeafen } =
    useVoiceStore(useShallow((s) => ({
      connectedChannelId: s.connectedChannelId, isMuted: s.isMuted, isDeafened: s.isDeafened, encryption: s.e2ee?.state ?? null,
      leaveVoiceChannel: s.leaveVoiceChannel, toggleMute: s.toggleMute, toggleDeafen: s.toggleDeafen,
    })));
  const room = useChatStore((s) => s.channels.find((c) => c.id === connectedChannelId));
  if (room) knownRooms.set(room.id, { name: room.name, serverId: room.serverId });
  const live = useConnectionQuality();
  // While the panel folds away after leaving, it keeps showing what it last showed.
  const last = useRef<{ known?: { name: string; serverId: string }; reading: ConnectionReading }>({ reading: MEASURING });
  if (connectedChannelId) last.current.known = knownRooms.get(connectedChannelId);
  if (live) last.current.reading = live;
  const { known, reading } = last.current;
  const muteShortcut = useKeybindLabel("toggle-mute");
  const deafenShortcut = useKeybindLabel("toggle-deafen");

  const openRoom = async () => {
    if (!connectedChannelId) return;
    const chat = useChatStore.getState();
    if (known && chat.activeServerId !== known.serverId) await chat.selectServer(known.serverId);
    useChatStore.getState().selectChannel(connectedChannelId);
  };

  return (
    <VoiceStatusPanel
      roomName={known?.name ?? "Room"}
      reading={reading}
      encryption={encryption}
      muted={isMuted}
      deafened={isDeafened}
      muteShortcut={muteShortcut}
      deafenShortcut={deafenShortcut}
      onOpenRoom={openRoom}
      onMute={toggleMute}
      onDeafen={toggleDeafen}
      onDisconnect={leaveVoiceChannel}
    />
  );
}

/** Shows the voice panel while connected; it unfolds when you join and folds away when you leave. */
export function VoiceStatusBar() {
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  return (
    <AnimatedList
      items={connected ? [{ key: "voice" }] : []}
      duration={ROW_MOTION_MS}
      renderItem={(item, state) => (
        <div key={item.key} className="fold-slot voice-panel-slot" data-state={state}>
          <div className="fold-slot-clip"><LiveVoicePanel /></div>
        </div>
      )}
    />
  );
}
