import { memo, useCallback, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ChevronRight, Lock, LockOpen, Plus } from "lucide-react";
import type { Channel, MemberWithUser, VoiceParticipant } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { requestCallTab } from "@/stores/voice/call-tab.js";
import { IconButton } from "@/components/ui/index.js";
import { GlideSurface } from "@/components/GlideSurface.js";
import { AnimatedList, type ItemState } from "@/components/AnimatedList.js";
import type { SidebarOverlay } from "./ChannelSidebarMenus.js";
import { AnimatedUserRows, CollapsedAvatars, createRoom, RoomRenameInput, ROW_MOTION_MS, toggleRoomLock, useOpenRoomBlock } from "./JoinVoiceHelpers.js";
import { MEMBER_DRAG_TYPE } from "./voicePresence.js";

/**
 * The event happened on the card itself. A person's profile card opens in a portal, and React
 * passes its clicks up to the room card all the same; those must not open or join the room.
 */
const onCard = (e: React.MouseEvent<HTMLElement>) => e.currentTarget.contains(e.target as Node);

interface RoomItemProps {
  room: Channel;
  participants: VoiceParticipant[];
  state: ItemState;
  serverId: string;
  members: MemberWithUser[];
  /** You're connected to it. */
  connected: boolean;
  /** It's the open view. */
  viewing: boolean;
  collapsed: boolean;
  canManage: boolean;
  /** You'd have to knock to get in. */
  mustKnock: boolean;
  renaming: boolean;
  dropTarget: boolean;
  voiceParticipants: VoiceUser[] | null;
  screenSharerIds: Set<string>;
  /** The callbacks are the same for every room, told which room: a card renders only when it changed. */
  onJoin: (room: Channel) => void;
  onToggleCollapse: (roomId: string) => void;
  onRenameDone: () => void;
  onMenu: (e: React.MouseEvent, room: Channel) => void;
  onDropTarget: (roomId: string | null) => void;
  onDropMember: (e: React.DragEvent, room: Channel) => void;
  onUserContextMenu?: (e: React.MouseEvent, userId: string, username: string, roomId: string) => void;
}

/**
 * A room as a card: its header (collapse, name, count) and the people in it, or just their faces
 * while collapsed. A click anywhere on the card opens the room on its Voice tab (joining it, or
 * knocking when it's locked, if you aren't in it).
 */
const RoomItem = memo(function RoomItem(live: RoomItemProps) {
  // A card on its way out shows what it showed last: leaving a room takes away its accent edge,
  // your row and everyone's live state at once, and none of that should flash as it slides out.
  const shown = useRef(live);
  if (live.state !== "exiting") shown.current = live;
  const props = live.state === "exiting" ? { ...shown.current, state: live.state } : live;
  const { room, participants, state, connected, viewing, collapsed, canManage, mustKnock, renaming } = props;
  const exiting = state === "exiting";
  const count = participants.length;
  const action = connected ? `Open ${room.name}` : mustKnock ? `Knock on ${room.name}` : `Join ${room.name}`;

  return (
    <div className="glide-slot room-slot" data-state={state} data-glide="">
        <div
          className="room voice-room-group"
          data-connected={connected || undefined}
          data-locked={room.isLocked || undefined}
          data-drop-target={props.dropTarget || undefined}
          onClick={(e) => {
            // The second click of a double click is skipped: the first already joined (or knocked).
            if (!exiting && !renaming && e.detail < 2 && onCard(e)) props.onJoin(room);
          }}
          onContextMenu={(e) => {
            if (!onCard(e)) return;
            e.preventDefault();
            e.stopPropagation();
            if (!exiting) props.onMenu(e, room);
          }}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes(MEMBER_DRAG_TYPE)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            props.onDropTarget(room.id);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) props.onDropTarget(null);
          }}
          onDrop={(e) => props.onDropMember(e, room)}
        >
          <GlideSurface>
            <div className="room-row" data-active={viewing || undefined}>
              <button
                type="button"
                className="room-collapse"
                aria-expanded={!collapsed}
                aria-label={collapsed ? `Show who's in ${room.name}` : `Hide who's in ${room.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onToggleCollapse(room.id);
                }}
              >
                <ChevronRight className="room-collapse-icon" aria-hidden="true" />
              </button>
              {renaming ? (
                <div className="room-row-main">
                  <RoomRenameInput channel={room} serverId={props.serverId} onDone={props.onRenameDone} />
                </div>
              ) : (
                <button
                  type="button"
                  className="room-row-main"
                  aria-label={`${action}, ${count} ${count === 1 ? "person" : "people"}${room.isLocked ? ", locked" : ""}`}
                  aria-current={viewing ? "page" : undefined}
                >
                  <span className="room-row-name">{room.name}</span>
                  {/* isLocked arrives from the server as 0 or 1; `0 && …` would render "0". */}
                  {room.isLocked && !canManage ? <Lock className="room-row-lock" aria-hidden="true" /> : null}
                </button>
              )}
              {/* One lock, after the name: for the room's creator and admins it is the toggle too,
                  showing the room's state (an open lock only while pointed at or focused). */}
              {canManage && !renaming && (
                <IconButton
                  size="sm"
                  label={room.isLocked ? "Unlock room" : "Lock room"}
                  icon={room.isLocked ? <Lock /> : <LockOpen />}
                  className="room-row-lock-toggle"
                  data-locked={room.isLocked ? "" : undefined}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleRoomLock(room.id, props.serverId);
                  }}
                />
              )}
              {collapsed && count > 0 && <CollapsedAvatars participants={participants} members={props.members} />}
              <span className="room-row-count tabular-nums" aria-hidden="true">{count}</span>
            </div>
            {!collapsed && count > 0 && (
              <div className="room-people">
                <AnimatedUserRows
                  participants={participants}
                  members={props.members}
                  roomId={room.id}
                  voiceParticipants={props.voiceParticipants}
                  screenSharerIds={props.screenSharerIds}
                  onUserContextMenu={props.onUserContextMenu}
                />
              </div>
            )}
          </GlideSurface>
        </div>
    </div>
  );
});

/**
 * "Create room" at the foot of the list. It slides away while the room rules say no (someone is
 * alone in a room: you, or someone you could join) and drops back when a room may be opened.
 */
export function CreateRoomRow({ serverId }: { serverId: string }) {
  const blocked = useOpenRoomBlock() !== null;
  return (
    <AnimatedList
      items={blocked ? [] : [{ key: "create-room" }]}
      duration={ROW_MOTION_MS}
      renderItem={(_, state) => (
        <div key="create-room" className="glide-slot" data-state={state} data-glide="">
          <button type="button" className="room-create" onClick={() => createRoom(serverId)} disabled={state === "exiting"}>
            <Plus className="room-create-icon" aria-hidden="true" />
            <span>Create room</span>
          </button>
        </div>
      )}
    />
  );
}

/**
 * The rooms, as cards docked at the foot of the sidebar: every room someone is in (and the one
 * you're in), with the people in each, who is talking, and their mute and deafen state. Click a
 * room to join it; locked rooms are knocked on. Each card collapses to a row of faces. Rooms and
 * people glide in and out as they come and go (src/lib/glide.ts).
 */
export function JoinVoiceSection({ serverId, isOwnerOrAdmin, renamingRoomId, collapsedRooms, onToggleRoomCollapse, onRenameDone, onOverlay }: {
  serverId: string;
  isOwnerOrAdmin: boolean;
  renamingRoomId: string | null;
  collapsedRooms: Set<string>;
  onToggleRoomCollapse: (roomId: string) => void;
  onRenameDone: () => void;
  onOverlay: (overlay: SidebarOverlay) => void;
}) {
  const selfId = useAuthStore((s) => s.user?.id);
  const { channels, members, activeChannelId } = useChatStore(useShallow((s) => ({
    channels: s.channels, members: s.members, activeChannelId: s.activeChannelId,
  })));
  const { channelParticipants, connectedChannelId, screenSharers, voiceParticipants } = useVoiceStore(useShallow((s) => ({
    channelParticipants: s.channelParticipants, connectedChannelId: s.connectedChannelId,
    screenSharers: s.screenSharers, voiceParticipants: s.participants,
  })));
  const [dropTargetRoomId, setDropTargetRoomId] = useState<string | null>(null);

  const rooms = useMemo(() => channels
    .filter((c) => c.type === "voice")
    .map((channel) => ({ key: channel.id, channel, participants: channelParticipants[channel.id] ?? [] }))
    .filter((r) => r.participants.length > 0 || r.channel.id === connectedChannelId), [channels, channelParticipants, connectedChannelId]);
  const screenSharerIds = useMemo(() => new Set(screenSharers.map((s) => s.participantId)), [screenSharers]);

  // Right-clicking someone: their volume in the room you're in, and moving them for owners and
  // admins. With neither to offer (yourself, or another room) it's the room's own menu.
  const onUserContextMenu = useCallback((e: React.MouseEvent, userId: string, username: string, roomId: string) => {
    const volume = roomId === connectedChannelId && userId !== selfId;
    if (!volume && !isOwnerOrAdmin) {
      const room = channels.find((c) => c.id === roomId);
      if (room) onOverlay({ kind: "roomMenu", x: e.clientX, y: e.clientY, room });
      return;
    }
    onOverlay({ kind: "userMenu", x: e.clientX, y: e.clientY, userId, username, roomId });
  }, [onOverlay, connectedChannelId, selfId, isOwnerOrAdmin, channels]);

  const mustKnock = (room: Channel) => !!room.isLocked && room.creatorId !== selfId && !isOwnerOrAdmin;

  // The cards' callbacks stay the same from render to render (RoomItem is memoized), reading what
  // they need as it is when they run.
  const now = useRef({ connectedChannelId, selfId, isOwnerOrAdmin, serverId, onOverlay, onToggleRoomCollapse });
  now.current = { connectedChannelId, selfId, isOwnerOrAdmin, serverId, onOverlay, onToggleRoomCollapse };

  /** Opens the room on its Voice tab (also when a stream had switched it to Streams). */
  const join = useCallback((room: Channel) => {
    const { connectedChannelId: connected, selfId: self, isOwnerOrAdmin: admin } = now.current;
    const { selectChannel } = useChatStore.getState();
    if (room.id === connected) {
      requestCallTab("voice");
      selectChannel(room.id);
      return;
    }
    if (!!room.isLocked && room.creatorId !== self && !admin) {
      gateway.send({ type: "room_knock", channelId: room.id });
      return;
    }
    requestCallTab("voice");
    selectChannel(room.id);
    useVoiceStore.getState().joinVoiceChannel(room.id);
  }, []);

  const inviteDroppedMember = useCallback((e: React.DragEvent, room: Channel) => {
    setDropTargetRoomId(null);
    try {
      const { userId } = JSON.parse(e.dataTransfer.getData(MEMBER_DRAG_TYPE)) as { userId?: string };
      if (userId) api.inviteToRoom(now.current.serverId, room.id, userId).catch(() => {});
    } catch {
      // Not a member drag.
    }
  }, []);

  const toggleCollapse = useCallback((roomId: string) => now.current.onToggleRoomCollapse(roomId), []);
  const openMenu = useCallback((e: React.MouseEvent, room: Channel) => (
    now.current.onOverlay({ kind: "roomMenu", x: e.clientX, y: e.clientY, room })
  ), []);

  return (
    <section className="room-dock" aria-label="Rooms">
      <div className="room-list">
        <AnimatedList
          items={rooms}
          duration={ROW_MOTION_MS}
          renderItem={({ channel: room, participants }, state) => (
            <RoomItem
              key={room.id}
              room={room}
              participants={participants}
              state={state}
              serverId={serverId}
              members={members}
              connected={connectedChannelId === room.id}
              viewing={activeChannelId === room.id}
              collapsed={collapsedRooms.has(room.id)}
              canManage={room.creatorId === selfId || isOwnerOrAdmin}
              mustKnock={mustKnock(room)}
              renaming={renamingRoomId === room.id}
              dropTarget={dropTargetRoomId === room.id}
              voiceParticipants={connectedChannelId === room.id ? voiceParticipants : null}
              screenSharerIds={screenSharerIds}
              onJoin={join}
              onToggleCollapse={toggleCollapse}
              onRenameDone={onRenameDone}
              onMenu={openMenu}
              onDropTarget={setDropTargetRoomId}
              onDropMember={inviteDroppedMember}
              onUserContextMenu={onUserContextMenu}
            />
          )}
        />
      </div>
    </section>
  );
}
