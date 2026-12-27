import { useShallow } from "zustand/react/shallow";
import type { Channel } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { useAuthStore } from "@/stores/auth.js";
import { markChannelsRead, useChatStore } from "@/stores/chat/index.js";
import { useNotifStore, type ChannelNotifSetting, type CategoryNotifSetting } from "@/stores/notifications.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { chosenServer, setRoomServer, useServersFor, type RoomJob } from "@/stores/serverChoices.js";
import type { ServerChoice } from "@/lib/api/voice.js";
import { ContextMenu, MenuList, Popover, type MenuEntry } from "@/components/ui/index.js";
import { PersonVolume } from "@/components/voice/PersonVolume.js";
import { ChannelSettingsModal, DeleteChannelDialog, deleteChannel } from "@/components/modals/ChannelSettingsModal.js";
import { CreateChannelModal } from "@/components/modals/CreateChannelModal.js";
import { createRoom, toggleRoomLock, useOpenRoomBlock } from "./JoinVoiceHelpers.js";

/** The one menu or modal the channel sidebar has open. */
export type SidebarOverlay =
  | { kind: "create"; parentId?: string }
  | { kind: "settings"; channel: Channel }
  | { kind: "delete"; channel: Channel }
  | { kind: "channelMenu"; x: number; y: number; channel: Channel }
  | { kind: "sidebarMenu"; x: number; y: number }
  | { kind: "roomMenu"; x: number; y: number; room: Channel }
  | { kind: "userMenu"; x: number; y: number; userId: string; username: string; roomId: string };

const DEFAULT_ROOM_BITRATE = 256_000;
const ROOM_BITRATES_KBPS = [64, 96, 128, 192, 256, 320, 384, 512];
const MUTE_DURATIONS: [minutes: number, label: string][] = [
  [15, "15 minutes"], [60, "1 hour"], [480, "8 hours"], [1440, "24 hours"], [-1, "Until I turn it back on"],
];
const CHANNEL_NOTIFY_OPTIONS: [ChannelNotifSetting, string][] = [
  ["all", "All messages"], ["only_mentions", "Only @mentions"], ["none", "Nothing"], ["default", "Default (category)"],
];
const CATEGORY_NOTIFY_OPTIONS: [CategoryNotifSetting, string][] = [
  ["all", "All messages"], ["only_mentions", "Only @mentions"], ["none", "Nothing"],
];
/** Lets LiveKit finish leaving the room before the server deletes it. */
const LEAVE_BEFORE_DELETE_MS = 300;

/** Mute-for-a-while submenu, plus the @mention mute and (when muted) Unmute. */
function muteSubmenu(muted: boolean, mentionsMuted: boolean, actions: {
  mute: (untilMs: number) => void;
  unmute: () => void;
  toggleMentions: () => void;
  close: () => void;
}): MenuEntry[] {
  return [
    ...MUTE_DURATIONS.map(([minutes, label]) => ({
      label,
      onClick: () => {
        actions.mute(minutes === -1 ? -1 : Date.now() + minutes * 60_000);
        actions.close();
      },
    })),
    { type: "separator" },
    { label: "Mute @mentions", checked: mentionsMuted, onClick: actions.toggleMentions, keepOpen: true },
    ...(muted ? [{ type: "separator" } as const, { label: "Unmute", onClick: () => { actions.unmute(); actions.close(); } }] : []),
  ];
}

function useChannelMenuItems(channel: Channel, isOwnerOrAdmin: boolean, collapsed: Set<string>, onToggleCollapse: (id: string) => void, open: (overlay: SidebarOverlay | null) => void) {
  const notif = useNotifStore();
  const isUnread = useChatStore((s) => s.unreadChannels.has(channel.id));
  const close = () => open(null);
  const then = (fn: () => void) => () => { fn(); close(); };
  const { id } = channel;
  const category = channel.type === "category";
  const noun = category ? "category" : "channel";
  // The store keeps a category's settings apart from a channel's; the menu is the same for both.
  const mute = category ? notif.muteCategory : notif.muteChannel;
  const unmute = category ? notif.unmuteCategory : notif.unmuteChannel;
  const mentionsMuted = category ? notif.isCategoryMentionMuted : notif.isChannelMentionMuted;
  const setMentionsMuted = category ? notif.setMuteCategoryMentions : notif.setMuteChannelMentions;
  const muted = (category ? notif.isCategoryMuted : notif.isChannelMuted)(id);
  const notify = category
    ? CATEGORY_NOTIFY_OPTIONS.map(([value, label]) => ({
      label, checked: (notif.categorySettings[id] ?? "all") === value, onClick: then(() => notif.setCategorySetting(id, value)),
    }))
    : CHANNEL_NOTIFY_OPTIONS.map(([value, label]) => ({
      label, checked: (notif.channelSettings[id] ?? "default") === value, onClick: then(() => notif.setChannelSetting(id, value)),
    }));
  const lead: MenuEntry[] = category
    ? [{ label: collapsed.has(id) ? "Expand" : "Collapse", onClick: then(() => onToggleCollapse(id)) }, { type: "separator" }]
    : isUnread ? [{ label: "Mark as read", onClick: then(() => void markChannelsRead([id])) }, { type: "separator" }] : [];
  return [
    ...lead,
    { label: "Notification settings", submenu: notify },
    {
      label: muted ? "Muted" : `Mute ${noun}`,
      onClick: then(() => (muted ? unmute(id) : mute(id, -1))),
      submenu: muteSubmenu(muted, mentionsMuted(id), {
        mute: (until) => mute(id, until),
        unmute: () => unmute(id),
        toggleMentions: () => setMentionsMuted(id, !mentionsMuted(id)),
        close,
      }),
    },
    ...(isOwnerOrAdmin ? [
      { type: "separator" } as const,
      ...(category ? [{ label: "Create channel", onClick: () => open({ kind: "create", parentId: id }) }] : []),
      { label: `Edit ${noun}`, onClick: () => open({ kind: "settings", channel }) },
      { label: `Delete ${noun}`, danger: true, onClick: () => open({ kind: "delete", channel }) },
    ] : []),
  ];
}

function ChannelMenu({ overlay, isOwnerOrAdmin, collapsed, onToggleCollapse, open }: {
  overlay: Extract<SidebarOverlay, { kind: "channelMenu" }>;
  isOwnerOrAdmin: boolean;
  collapsed: Set<string>;
  onToggleCollapse: (id: string) => void;
  open: (overlay: SidebarOverlay | null) => void;
}) {
  const items = useChannelMenuItems(overlay.channel, isOwnerOrAdmin, collapsed, onToggleCollapse, open);
  return <ContextMenu x={overlay.x} y={overlay.y} onClose={() => open(null)} items={items} />;
}

function roomMenuItems(room: Channel, serverId: string, actions: { rename: () => void; close: () => void }): MenuEntry[] {
  const { close } = actions;
  const bitrate = room.bitrate ?? DEFAULT_ROOM_BITRATE;
  const setBitrate = (bps: number) => {
    useChatStore.setState((s) => ({ channels: s.channels.map((c) => (c.id === room.id ? { ...c, bitrate: bps } : c)) }));
    api.updateChannel(serverId, room.id, { bitrate: bps }).catch(() => {
      useChatStore.setState((s) => ({ channels: s.channels.map((c) => (c.id === room.id ? { ...c, bitrate: room.bitrate } : c)) }));
    });
    const voice = useVoiceStore.getState();
    if (voice.connectedChannelId === room.id) voice.applyBitrate(bps);
  };
  const remove = async () => {
    close();
    try {
      const voice = useVoiceStore.getState();
      if (voice.connectedChannelId === room.id) {
        voice.leaveVoiceChannel();
        await new Promise((resolve) => setTimeout(resolve, LEAVE_BEFORE_DELETE_MS));
      }
      await deleteChannel(serverId, room.id);
    } catch (err) {
      dbg("ui", "Failed to delete room:", err);
    }
  };

  return [
    { label: "Rename room", onClick: () => { actions.rename(); close(); } },
    { label: room.isLocked ? "Unlock room" : "Lock room", onClick: () => { toggleRoomLock(room.id, serverId); close(); } },
    {
      label: `Bitrate: ${bitrate / 1000} kbps`,
      submenu: ROOM_BITRATES_KBPS.map((kbps) => ({
        label: `${kbps} kbps`,
        checked: bitrate === kbps * 1000,
        onClick: () => { setBitrate(kbps * 1000); close(); },
      })),
    },
    { type: "separator" },
    { label: "Delete room", danger: true, onClick: remove },
  ];
}

/** Which server does a job for a room (its calls, its music), for admins, when there is more than one. */
function serverItem(job: RoomJob, label: string, room: Channel, serverId: string, servers: ServerChoice[], defaultId: string | null | undefined, close: () => void): MenuEntry {
  const own = servers.find((s) => s.id === room[job]);
  const fallback = chosenServer(servers, defaultId);
  const choose = (id: string | null) => () => {
    close();
    if (id === (own?.id ?? null)) return;
    setRoomServer(serverId, room.id, job, id).catch((e) => dbg("ui", `Choosing the ${job} failed`, e));
  };
  return {
    label: `${label}: ${own?.name ?? "default"}`,
    submenu: [
      { label: `Default (${fallback?.name})`, checked: !own, onClick: choose(null) },
      ...servers.map((s) => ({ label: s.up ? s.name : `${s.name} (not answering)`, checked: own?.id === s.id, onClick: choose(s.id) })),
    ],
  };
}

/** Right-click on the channel list: create a channel or a room, and mark everything read. */
function SidebarMenu({ overlay, serverId, isOwnerOrAdmin, open }: {
  overlay: Extract<SidebarOverlay, { kind: "sidebarMenu" }>;
  serverId: string;
  isOwnerOrAdmin: boolean;
  open: (overlay: SidebarOverlay | null) => void;
}) {
  const hasUnread = useChatStore((s) => s.unreadChannels.size > 0 || Object.keys(s.mentionCounts).length > 0);
  const canOpenRoom = useOpenRoomBlock() === null;
  const close = () => open(null);
  const items: MenuEntry[] = [
    ...(isOwnerOrAdmin ? [{ label: "Create channel", onClick: () => open({ kind: "create" }) }] : []),
    ...(canOpenRoom ? [{ label: "Create room", onClick: () => { close(); createRoom(serverId); } }] : []),
  ];
  if (items.length > 0) items.push({ type: "separator" });
  items.push({
    label: "Mark all as read",
    disabled: !hasUnread,
    onClick: () => {
      const { unreadChannels, mentionCounts } = useChatStore.getState();
      void markChannelsRead([...new Set([...unreadChannels, ...Object.keys(mentionCounts)])]);
      close();
    },
  });
  return <ContextMenu x={overlay.x} y={overlay.y} onClose={close} items={items} />;
}

export function ChannelSidebarMenus({
  overlay, open, serverId, isOwnerOrAdmin, collapsed, onToggleCollapse, collapsedRooms, onToggleRoomCollapse, onRenameRoom,
}: {
  overlay: SidebarOverlay | null;
  open: (overlay: SidebarOverlay | null) => void;
  serverId: string;
  isOwnerOrAdmin: boolean;
  collapsed: Set<string>;
  onToggleCollapse: (id: string) => void;
  /** Rooms showing only their faces instead of the list of people. */
  collapsedRooms: Set<string>;
  onToggleRoomCollapse: (roomId: string) => void;
  onRenameRoom: (roomId: string) => void;
}) {
  const selfId = useAuthStore((s) => s.user?.id);
  const rooms = useChatStore(useShallow((s) => s.channels.filter((c) => c.isRoom)));
  const channelParticipants = useVoiceStore((s) => s.channelParticipants);
  const choosing = isOwnerOrAdmin && overlay?.kind === "roomMenu";
  const voiceServers = useServersFor("voiceServer", choosing);
  const musicServers = useServersFor("musicServer", choosing);
  const community = useChatStore((s) => s.servers.find((sv) => sv.id === serverId));
  const close = () => open(null);
  if (!overlay) return null;

  // The dialogs put themselves on the modal layer (LayerPortal).
  switch (overlay.kind) {
    case "create":
      return <CreateChannelModal serverId={serverId} parentId={overlay.parentId} onClose={close} />;
    case "settings":
      return <ChannelSettingsModal channel={overlay.channel} serverId={serverId} onClose={close} />;
    case "delete":
      return <DeleteChannelDialog channel={overlay.channel} serverId={serverId} onCancel={close} onDeleted={close} />;
    case "channelMenu":
      return <ChannelMenu overlay={overlay} isOwnerOrAdmin={isOwnerOrAdmin} collapsed={collapsed} onToggleCollapse={onToggleCollapse} open={open} />;
    case "sidebarMenu":
      return <SidebarMenu overlay={overlay} serverId={serverId} isOwnerOrAdmin={isOwnerOrAdmin} open={open} />;
    case "roomMenu": {
      const { room } = overlay;
      const items: MenuEntry[] = [{
        label: collapsedRooms.has(room.id) ? "Show people" : "Show faces only",
        onClick: () => { onToggleRoomCollapse(room.id); close(); },
      }];
      if (room.creatorId === selfId || isOwnerOrAdmin) {
        items.push({ type: "separator" }, ...roomMenuItems(room, serverId, { rename: () => onRenameRoom(room.id), close }));
        // Before the separator above Delete.
        if (isOwnerOrAdmin && voiceServers.length > 0) items.splice(-2, 0, serverItem("voiceServer", "Voice server", room, serverId, voiceServers, community?.voiceServer, close));
        if (isOwnerOrAdmin && musicServers.length > 0) items.splice(-2, 0, serverItem("musicServer", "Music from", room, serverId, musicServers, community?.musicServer, close));
      }
      return <ContextMenu x={overlay.x} y={overlay.y} onClose={close} items={items} />;
    }
    case "userMenu": {
      const otherRooms = rooms.filter((r) => r.id !== overlay.roomId && (channelParticipants[r.id]?.length ?? 0) > 0);
      const moves: MenuEntry[] = !isOwnerOrAdmin
        ? []
        : otherRooms.length > 0
          ? [
              { type: "label", label: "Move to" },
              ...otherRooms.map((r) => ({
                label: r.name,
                onClick: () => {
                  api.moveUserToRoom(serverId, overlay.roomId, overlay.userId, r.id).catch((err) => dbg("ui", "[move-user] failed:", err));
                  close();
                },
              })),
            ]
          : [{ label: "No other active rooms", disabled: true }];
      // Server mute and deafen: kept until lifted, in every call of this server.
      const flags = channelParticipants[overlay.roomId]?.find((p) => p.userId === overlay.userId);
      const moderate = (moderation: { muted: boolean; deafened: boolean }) => {
        api.setVoiceModeration(serverId, overlay.userId, moderation).catch((err) => dbg("ui", "[voice-moderation] failed:", err));
        close();
      };
      const moderation: MenuEntry[] = isOwnerOrAdmin && overlay.userId !== selfId
        ? [
            { label: "Server mute", checked: !!flags?.serverMuted, onClick: () => moderate({ muted: !flags?.serverMuted, deafened: !!flags?.serverDeafened }) },
            { label: "Server deafen", checked: !!flags?.serverDeafened, onClick: () => moderate({ muted: !!flags?.serverMuted, deafened: !flags?.serverDeafened }) },
          ]
        : [];
      const actions = moderation.length > 0 && moves.length > 0 ? [...moderation, { type: "separator" } as const, ...moves] : [...moderation, ...moves];
      return <PersonMenu overlay={overlay} adjustable={overlay.userId !== selfId} moves={actions} onClose={close} />;
    }
  }
}

/**
 * Right-clicking someone in a room: how loud you hear them (in the room you're in) and, for
 * owners and admins, server mute and deafen and where to move them. Opens at the pointer.
 */
function PersonMenu({ overlay, adjustable, moves, onClose }: {
  overlay: Extract<SidebarOverlay, { kind: "userMenu" }>;
  /** Someone other than you. */
  adjustable: boolean;
  moves: MenuEntry[];
  onClose: () => void;
}) {
  const { connectedChannelId, volume, setParticipantVolume } = useVoiceStore(useShallow((s) => ({
    connectedChannelId: s.connectedChannelId,
    volume: s.participantVolumes[overlay.userId] ?? 1,
    setParticipantVolume: s.setParticipantVolume,
  })));
  const showVolume = adjustable && overlay.roomId === connectedChannelId;
  return (
    <Popover
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      anchor={{ left: overlay.x, top: overlay.y, right: overlay.x, bottom: overlay.y }}
      side="right"
      align="start"
      offset={2}
      autoFocus="first"
      aria-label={overlay.username}
      className="person-menu"
    >
      {showVolume && <PersonVolume username={overlay.username} volume={volume} onChange={(v) => setParticipantVolume(overlay.userId, v)} />}
      {showVolume && moves.length > 0 && <div className="person-menu-separator" role="separator" />}
      {moves.length > 0 && <MenuList entries={moves} onClose={onClose} autoFocus="none" aria-label={`Moderate ${overlay.username}`} />}
    </Popover>
  );
}
