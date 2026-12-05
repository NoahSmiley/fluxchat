import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { Channel } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useNotifStore, type ChannelNotifSetting, type CategoryNotifSetting } from "@/stores/notifications.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { ContextMenu, MenuList, Popover, type ContextMenuEntry } from "@/components/ui/index.js";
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
}): ContextMenuEntry[] {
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

  if (channel.type === "category") {
    const muted = notif.isCategoryMuted(channel.id);
    const setting = notif.categorySettings[channel.id] ?? "all";
    const items: ContextMenuEntry[] = [
      { label: collapsed.has(channel.id) ? "Expand" : "Collapse", onClick: then(() => onToggleCollapse(channel.id)) },
      { type: "separator" },
      {
        label: "Notification settings",
        submenu: CATEGORY_NOTIFY_OPTIONS.map(([value, label]) => ({
          label, checked: setting === value, onClick: then(() => notif.setCategorySetting(channel.id, value)),
        })),
      },
      {
        label: muted ? "Muted" : "Mute category",
        onClick: then(() => (muted ? notif.unmuteCategory(channel.id) : notif.muteCategory(channel.id, -1))),
        submenu: muteSubmenu(muted, notif.isCategoryMentionMuted(channel.id), {
          mute: (until) => notif.muteCategory(channel.id, until),
          unmute: () => notif.unmuteCategory(channel.id),
          toggleMentions: () => notif.setMuteCategoryMentions(channel.id, !notif.isCategoryMentionMuted(channel.id)),
          close,
        }),
      },
    ];
    if (isOwnerOrAdmin) {
      items.push(
        { type: "separator" },
        { label: "Create channel", onClick: () => open({ kind: "create", parentId: channel.id }) },
        { label: "Edit category", onClick: () => open({ kind: "settings", channel }) },
        { label: "Delete category", danger: true, onClick: () => open({ kind: "delete", channel }) },
      );
    }
    return items;
  }

  const muted = notif.isChannelMuted(channel.id);
  const setting = notif.channelSettings[channel.id] ?? "default";
  const items: ContextMenuEntry[] = [
    ...(isUnread ? [
      { label: "Mark as read", onClick: then(() => useChatStore.getState().markChannelRead(channel.id)) },
      { type: "separator" } as const,
    ] : []),
    {
      label: "Notification settings",
      submenu: CHANNEL_NOTIFY_OPTIONS.map(([value, label]) => ({
        label, checked: setting === value, onClick: then(() => notif.setChannelSetting(channel.id, value)),
      })),
    },
    {
      label: muted ? "Muted" : "Mute channel",
      onClick: then(() => (muted ? notif.unmuteChannel(channel.id) : notif.muteChannel(channel.id, -1))),
      submenu: muteSubmenu(muted, notif.isChannelMentionMuted(channel.id), {
        mute: (until) => notif.muteChannel(channel.id, until),
        unmute: () => notif.unmuteChannel(channel.id),
        toggleMentions: () => notif.setMuteChannelMentions(channel.id, !notif.isChannelMentionMuted(channel.id)),
        close,
      }),
    },
  ];
  if (isOwnerOrAdmin) {
    items.push(
      { type: "separator" },
      { label: "Edit channel", onClick: () => open({ kind: "settings", channel }) },
      { label: "Delete channel", danger: true, onClick: () => open({ kind: "delete", channel }) },
    );
  }
  return items;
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

function roomMenuItems(room: Channel, serverId: string, actions: { rename: () => void; close: () => void }): ContextMenuEntry[] {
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
  const items: ContextMenuEntry[] = [
    ...(isOwnerOrAdmin ? [{ label: "Create channel", onClick: () => open({ kind: "create" }) }] : []),
    ...(canOpenRoom ? [{ label: "Create room", onClick: () => { close(); createRoom(serverId); } }] : []),
  ];
  if (items.length > 0) items.push({ type: "separator" });
  items.push({
    label: "Mark all as read",
    disabled: !hasUnread,
    onClick: () => {
      const { markChannelRead, unreadChannels, mentionCounts } = useChatStore.getState();
      for (const id of new Set([...unreadChannels, ...Object.keys(mentionCounts)])) markChannelRead(id);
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
  const close = () => open(null);
  if (!overlay) return null;

  switch (overlay.kind) {
    case "create":
      return createPortal(<CreateChannelModal serverId={serverId} parentId={overlay.parentId} onClose={close} />, document.body);
    case "settings":
      return createPortal(<ChannelSettingsModal channel={overlay.channel} serverId={serverId} onClose={close} />, document.body);
    case "delete":
      return createPortal(
        <DeleteChannelDialog channel={overlay.channel} serverId={serverId} onCancel={close} onDeleted={close} />,
        document.body,
      );
    case "channelMenu":
      return <ChannelMenu overlay={overlay} isOwnerOrAdmin={isOwnerOrAdmin} collapsed={collapsed} onToggleCollapse={onToggleCollapse} open={open} />;
    case "sidebarMenu":
      return <SidebarMenu overlay={overlay} serverId={serverId} isOwnerOrAdmin={isOwnerOrAdmin} open={open} />;
    case "roomMenu": {
      const { room } = overlay;
      const items: ContextMenuEntry[] = [{
        label: collapsedRooms.has(room.id) ? "Show people" : "Show faces only",
        onClick: () => { onToggleRoomCollapse(room.id); close(); },
      }];
      if (room.creatorId === selfId || isOwnerOrAdmin) {
        items.push({ type: "separator" }, ...roomMenuItems(room, serverId, { rename: () => onRenameRoom(room.id), close }));
      }
      return <ContextMenu x={overlay.x} y={overlay.y} onClose={close} items={items} />;
    }
    case "userMenu": {
      const otherRooms = rooms.filter((r) => r.id !== overlay.roomId && (channelParticipants[r.id]?.length ?? 0) > 0);
      const moves: ContextMenuEntry[] = !isOwnerOrAdmin
        ? []
        : otherRooms.length > 0
          ? [
              { type: "label", label: `Move ${overlay.username} to` },
              ...otherRooms.map((r) => ({
                label: r.name,
                onClick: () => {
                  api.moveUserToRoom(serverId, overlay.roomId, overlay.userId, r.id).catch((err) => dbg("ui", "[move-user] failed:", err));
                  close();
                },
              })),
            ]
          : [{ label: "No other active rooms", disabled: true }];
      return <PersonMenu overlay={overlay} adjustable={overlay.userId !== selfId} moves={moves} onClose={close} />;
    }
  }
}

/**
 * Right-clicking someone in a room: how loud you hear them (in the room you're in) and, for
 * owners and admins, where to move them. Opens at the pointer.
 */
function PersonMenu({ overlay, adjustable, moves, onClose }: {
  overlay: Extract<SidebarOverlay, { kind: "userMenu" }>;
  /** Someone other than you. */
  adjustable: boolean;
  moves: ContextMenuEntry[];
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
      {moves.length > 0 && <MenuList entries={moves} onClose={onClose} autoFocus="none" aria-label={`Move ${overlay.username}`} />}
    </Popover>
  );
}
