import { useLayoutEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { Headphones, HeadphoneOff, Lock, PhoneOff } from "lucide-react";
import type { E2EEState } from "@/lib/e2ee/call.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useKeybindsStore, type KeybindAction } from "@/stores/keybinds.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { IconButton, Tooltip } from "@/components/ui/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { ROW_MOTION_MS } from "@/components/sidebar/JoinVoiceHelpers.js";
import { qualityDetail, qualityLabel, useCallQuality, type CallQuality } from "./callQuality.js";
import { SignalBars } from "./ConnectionReadout.js";
import { MicButton, useMicLook, type MicLook } from "./MicButton.js";

const MEASURING: CallQuality = { grade: "unknown", reconnecting: false, rttMs: null, jitterMs: null };

/** Room names by id, so the panel keeps its label while the DM view has the channels unloaded. */
const knownRooms = new Map<string, { name: string; serverId: string }>();

/**
 * Notes the connected room's name while the channels are loaded, also while the panel is away
 * (your room on screen), so the panel can still name the room when it comes back in the DM view.
 */
function useRememberRoom() {
  const connectedChannelId = useVoiceStore((s) => s.connectedChannelId);
  const room = useChatStore((s) => (connectedChannelId ? s.channels.find((c) => c.id === connectedChannelId) : undefined));
  if (room) knownRooms.set(room.id, { name: room.name, serverId: room.serverId });
}

function useKeybindLabel(action: KeybindAction) {
  return useKeybindsStore((s) => s.keybinds.find((k) => k.action === action)?.label ?? undefined);
}

/**
 * The panel's word for the call: the connection's grade, in the call header's words. Encryption
 * that failed or is still being set up says so instead, unless the call is reconnecting.
 */
function panelState(quality: CallQuality, encryption: E2EEState | null, moderated: "muted" | "deafened" | null): string {
  if (moderated === "deafened") return "Deafened by a moderator";
  if (moderated === "muted") return "Muted by a moderator";
  if (!quality.reconnecting && encryption === "failed") return "Not encrypted";
  if (!quality.reconnecting && encryption === "securing") return "Securing";
  return qualityLabel(quality);
}

/**
 * The voice panel at the foot of the sidebar, one compact block: how the connection is doing and
 * the room you're in on the left, mute, deafen and disconnect on the right.
 */
function LiveVoicePanel() {
  const { connectedChannelId, isDeafened, serverMuted, serverDeafened, encryption, leaveVoiceChannel, toggleDeafen } =
    useVoiceStore(useShallow((s) => ({
      connectedChannelId: s.connectedChannelId, isDeafened: s.isDeafened, encryption: s.e2ee?.state ?? null,
      serverMuted: s.serverMuted, serverDeafened: s.serverDeafened,
      leaveVoiceChannel: s.leaveVoiceChannel, toggleDeafen: s.toggleDeafen,
    })));
  const moderated = serverDeafened ? "deafened" : serverMuted ? "muted" : null;
  const room = useChatStore((s) => s.channels.find((c) => c.id === connectedChannelId));
  if (room) knownRooms.set(room.id, { name: room.name, serverId: room.serverId });
  const quality = useCallQuality();
  // The mic as the call shows it: your mute, push to mute held, push to talk waiting.
  const micLook = useMicLook();
  // While the panel slides away after leaving, it keeps showing what it last showed: leaving
  // resets mute, deafen and encryption, and the panel shouldn't change as it goes.
  const last = useRef<{
    known?: { name: string; serverId: string };
    quality: CallQuality;
    mic: MicLook;
    deafened: boolean;
    encryption: E2EEState | null;
  }>({ quality: MEASURING, mic: micLook, deafened: isDeafened, encryption });
  if (connectedChannelId) {
    last.current.known = knownRooms.get(connectedChannelId);
    last.current.quality = quality;
    last.current.mic = micLook;
    last.current.deafened = isDeafened;
    last.current.encryption = encryption;
  }
  // The call's end-to-end encryption; a lock shows once it's in place.
  const { known, quality: shownQuality, mic, deafened, encryption: shownEncryption } = last.current;
  const detail = qualityDetail(shownQuality);
  const muteShortcut = useKeybindLabel("toggle-mute");
  const deafenShortcut = useKeybindLabel("toggle-deafen");

  const openRoom = async () => {
    if (!connectedChannelId) return;
    const chat = useChatStore.getState();
    if (known && chat.activeServerId !== known.serverId) await chat.selectServer(known.serverId);
    useChatStore.getState().selectChannel(connectedChannelId);
  };

  const state = panelState(shownQuality, shownEncryption, connectedChannelId ? moderated : null);
  // A moderator's word can be cut short in the panel; the tooltip says it whole.
  const moderation = connectedChannelId && moderated ? state : null;

  return (
    <section className="voice-panel" aria-label="Voice connection">
      <div className="voice-panel-info">
        <Tooltip content={[moderation, detail, shownEncryption === "encrypted" ? "End-to-end encrypted" : null].filter(Boolean).join(". ")} side="top" align="start">
          <span className="voice-panel-status" data-grade={shownQuality.grade} data-encryption={shownEncryption ?? undefined} tabIndex={0}>
            <SignalBars grade={shownQuality.grade} />
            <span className="voice-panel-state">{state}</span>
            {shownEncryption === "encrypted" && <Lock className="voice-panel-lock" aria-label="End-to-end encrypted" />}
          </span>
        </Tooltip>
        <button type="button" className="voice-panel-room" onClick={openRoom}>{known?.name ?? "Room"}</button>
      </div>
      <div className="voice-panel-controls">
        <MicButton variant="ghost" look={mic} shortcut={muteShortcut} />
        <IconButton
          label={serverDeafened ? "Deafened by a moderator" : deafened ? "Undeafen" : "Deafen"}
          shortcut={serverDeafened ? undefined : deafenShortcut}
          pressed={deafened || serverDeafened}
          pressedTone="danger"
          variant="ghost"
          disabled={serverDeafened}
          icon={deafened || serverDeafened ? <HeadphoneOff /> : <Headphones />}
          onClick={toggleDeafen}
        />
        <IconButton label="Disconnect" variant="ghost" icon={<PhoneOff />} className="call-leave" onClick={leaveVoiceChannel} />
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

/** Your connected room is the open view: its header and controls show the call, mute, deafen and leave. */
function useRoomOnScreen(): boolean {
  const connectedChannelId = useVoiceStore((s) => s.connectedChannelId);
  const activeChannelId = useChatStore((s) => s.activeChannelId);
  const showingDMs = useDMStore((s) => s.showingDMs);
  return !!connectedChannelId && !showingDMs && activeChannelId === connectedChannelId;
}

/**
 * The voice panel while connected, docked at the foot of the sidebar. It slides up from the
 * sidebar's bottom edge on joining, the rooms rising with it, and back down on leaving
 * (src/lib/glide.ts moves both). While your room is on screen it slides away the same way, since
 * the call's header and controls say all it would, and it comes back when you look elsewhere.
 */
export function VoiceStatusBar() {
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  const roomOnScreen = useRoomOnScreen();
  const shown = connected && !roomOnScreen;
  useRememberRoom();
  const slot = useRef<HTMLDivElement | null>(null);

  // In the same commit as the panel, so the rooms move in the same glide.
  useLayoutEffect(() => {
    const el = slot.current;
    const sidebar = el?.closest<HTMLElement>(".app-sidebar");
    if (!el || !sidebar) return;
    const reserve = () => reserveVoicePanel(sidebar, shown ? el.offsetHeight : 0);
    reserve();
    if (!shown || typeof ResizeObserver !== "function") return;
    const resize = new ResizeObserver(reserve);
    resize.observe(el);
    return () => resize.disconnect();
  }, [shown]);

  return (
    <AnimatedList
      items={shown ? [{ key: "voice" }] : []}
      duration={ROW_MOTION_MS}
      renderItem={(item, state) => (
        <div key={item.key} ref={slot} className="voice-panel-slot" data-state={state}>
          <div className="voice-panel-band" data-glide="panel"><LiveVoicePanel /></div>
        </div>
      )}
    />
  );
}
