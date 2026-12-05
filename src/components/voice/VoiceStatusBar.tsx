import { useLayoutEffect, useRef } from "react";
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

const MEASURING: ConnectionReading = { quality: "unknown", reconnecting: false, detail: "Measuring the connection" };

/** Room names by id, so the panel keeps its label while the DM view has the channels unloaded. */
const knownRooms = new Map<string, { name: string; serverId: string }>();

function useKeybindLabel(action: KeybindAction) {
  return useKeybindsStore((s) => s.keybinds.find((k) => k.action === action)?.label ?? undefined);
}

/**
 * The voice panel at the foot of the sidebar, one compact block: how the connection is doing and
 * the room you're in on the left, mute, deafen and disconnect on the right.
 */
function LiveVoicePanel() {
  const { connectedChannelId, isMuted, isDeafened, encryption, leaveVoiceChannel, toggleMute, toggleDeafen } =
    useVoiceStore(useShallow((s) => ({
      connectedChannelId: s.connectedChannelId, isMuted: s.isMuted, isDeafened: s.isDeafened, encryption: s.e2ee?.state ?? null,
      leaveVoiceChannel: s.leaveVoiceChannel, toggleMute: s.toggleMute, toggleDeafen: s.toggleDeafen,
    })));
  const room = useChatStore((s) => s.channels.find((c) => c.id === connectedChannelId));
  if (room) knownRooms.set(room.id, { name: room.name, serverId: room.serverId });
  const live = useConnectionQuality();
  // While the panel slides away after leaving, it keeps showing what it last showed: leaving
  // resets mute, deafen and encryption, and the panel shouldn't change as it goes.
  const last = useRef<{
    known?: { name: string; serverId: string };
    reading: ConnectionReading;
    muted: boolean;
    deafened: boolean;
    encryption: E2EEState | null;
  }>({ reading: MEASURING, muted: isMuted, deafened: isDeafened, encryption });
  if (connectedChannelId) {
    last.current.known = knownRooms.get(connectedChannelId);
    last.current.muted = isMuted;
    last.current.deafened = isDeafened;
    last.current.encryption = encryption;
  }
  if (live) last.current.reading = live;
  // The call's end-to-end encryption; a lock shows once it's in place.
  const { known, reading, muted, deafened, encryption: shownEncryption } = last.current;
  const muteShortcut = useKeybindLabel("toggle-mute");
  const deafenShortcut = useKeybindLabel("toggle-deafen");

  const openRoom = async () => {
    if (!connectedChannelId) return;
    const chat = useChatStore.getState();
    if (known && chat.activeServerId !== known.serverId) await chat.selectServer(known.serverId);
    useChatStore.getState().selectChannel(connectedChannelId);
  };

  return (
    <section className="voice-panel" aria-label="Voice connection">
      <div className="voice-panel-info">
        <Tooltip content={shownEncryption === "encrypted" ? `${reading.detail}. End-to-end encrypted` : reading.detail} side="top" align="start">
          <span className="voice-panel-status" data-quality={reading.quality} data-encryption={shownEncryption ?? undefined} tabIndex={0}>
            <QualityBars quality={reading.quality} />
            <span className="voice-panel-state">
              {reading.reconnecting ? "Reconnecting" : shownEncryption === "failed" ? "Not encrypted" : shownEncryption === "securing" ? "Securing" : "Connected"}
            </span>
            {shownEncryption === "encrypted" && <Lock className="voice-panel-lock" aria-label="End-to-end encrypted" />}
          </span>
        </Tooltip>
        <button type="button" className="voice-panel-room" onClick={openRoom}>{known?.name ?? "Room"}</button>
      </div>
      <div className="voice-panel-controls">
        <IconButton
          label={muted ? "Unmute" : "Mute"}
          shortcut={muteShortcut}
          pressed={muted}
          pressedTone="danger"
          variant="ghost"
          icon={muted ? <MicOff /> : <Mic />}
          onClick={toggleMute}
        />
        <IconButton
          label={deafened ? "Undeafen" : "Deafen"}
          shortcut={deafenShortcut}
          pressed={deafened}
          pressedTone="danger"
          variant="ghost"
          icon={deafened ? <HeadphoneOff /> : <Headphones />}
          onClick={toggleDeafen}
        />
        <IconButton label="Disconnect" variant="ghost" icon={<PhoneOff />} className="voice-panel-leave" onClick={leaveVoiceChannel} />
      </div>
    </section>
  );
}

/**
 * Makes room at the end of the sidebar's scroll for the voice panel lying over its foot. A list
 * scrolled to its end stays at its end.
 */
function reserveVoicePanel(sidebar: HTMLElement, height: number) {
  const scroll = sidebar.querySelector<HTMLElement>(".sidebar-scroll");
  const atEnd = !!scroll && scroll.scrollHeight > scroll.clientHeight
    && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 2;
  sidebar.style.setProperty("--voice-panel-height", `${height}px`);
  if (atEnd) scroll.scrollTop = scroll.scrollHeight;
}

/**
 * The voice panel while connected, docked at the foot of the sidebar. It slides up from the
 * sidebar's bottom edge on joining, the rooms rising with it, and back down on leaving
 * (src/lib/glide.ts moves both).
 */
export function VoiceStatusBar() {
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  const slot = useRef<HTMLDivElement | null>(null);

  // In the same commit as the panel, so the rooms move in the same glide.
  useLayoutEffect(() => {
    const el = slot.current;
    const sidebar = el?.closest<HTMLElement>(".app-sidebar");
    if (!el || !sidebar) return;
    const reserve = () => reserveVoicePanel(sidebar, connected ? el.offsetHeight : 0);
    reserve();
    if (!connected || typeof ResizeObserver !== "function") return;
    const resize = new ResizeObserver(reserve);
    resize.observe(el);
    return () => resize.disconnect();
  }, [connected]);

  return (
    <AnimatedList
      items={connected ? [{ key: "voice" }] : []}
      duration={ROW_MOTION_MS}
      renderItem={(item, state) => (
        <div key={item.key} ref={slot} className="voice-panel-slot" data-state={state}>
          <div data-glide="panel"><LiveVoicePanel /></div>
        </div>
      )}
    />
  );
}
