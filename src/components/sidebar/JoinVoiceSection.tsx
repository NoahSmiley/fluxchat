import { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { ChevronRight, Plus } from "lucide-react";
import type { Channel } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { loadCollapsedRooms, saveCollapsedRooms } from "@/lib/channel-tree.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import type { SidebarOverlay } from "./ChannelSidebarMenus.js";
import { CollapsedAvatars, RoomRenameInput, LockToggleButton, AnimatedUserRows } from "./JoinVoiceHelpers.js";
import { useToggleSet } from "./useToggleSet.js";

const ROOM_ANIMATION_MS = 500;
const CREATE_BUTTON_EXIT_MS = 350;
const MEMBER_DRAG_TYPE = "application/flux-member";

/** Tracks its height while shown so the exit animation can start from it. */
function RoomWrapper({ className, isExiting, children }: { className: string; isExiting: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef(0);

  useLayoutEffect(() => {
    if (!isExiting && ref.current) lastHeightRef.current = ref.current.offsetHeight;
  });

  useLayoutEffect(() => {
    if (isExiting) ref.current?.style.setProperty("--room-h", `${lastHeightRef.current}px`);
  }, [isExiting]);

  return <div ref={ref} className={className}>{children}</div>;
}

/** "Create Room" shows when nobody is in a room or some room already has company; it animates in and out. */
function useCreateButtonAnimation(show: boolean) {
  const [visible, setVisible] = useState(show);
  const [animation, setAnimation] = useState("");
  const wasShown = useRef(show);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (show === wasShown.current) return;
    wasShown.current = show;
    clearTimeout(timer.current);
    if (show) {
      setVisible(true);
      setAnimation("create-room-btn-enter");
    } else {
      setAnimation("create-room-btn-exit");
      timer.current = setTimeout(() => {
        setVisible(false);
        setAnimation("");
      }, CREATE_BUTTON_EXIT_MS);
    }
  }, [show]);

  useEffect(() => () => clearTimeout(timer.current), []);
  return { visible, animation };
}

export function JoinVoiceSection({ serverId, isOwnerOrAdmin, renamingRoomId, onRenameDone, onOverlay }: {
  serverId: string;
  isOwnerOrAdmin: boolean;
  renamingRoomId: string | null;
  onRenameDone: () => void;
  onOverlay: (overlay: SidebarOverlay) => void;
}) {
  const selfId = useAuthStore((s) => s.user?.id);
  const { channels, members, selectChannel } = useChatStore(useShallow((s) => ({
    channels: s.channels, members: s.members, selectChannel: s.selectChannel,
  })));
  const { channelParticipants, connectedChannelId, connecting, screenSharers, voiceParticipants } = useVoiceStore(useShallow((s) => ({
    channelParticipants: s.channelParticipants, connectedChannelId: s.connectedChannelId, connecting: s.connecting,
    screenSharers: s.screenSharers, voiceParticipants: s.participants,
  })));
  const [collapsedRooms, toggleRoomCollapsed] = useToggleSet(loadCollapsedRooms, saveCollapsedRooms);
  const [dropTargetRoomId, setDropTargetRoomId] = useState<string | null>(null);

  const inVoice = !!connectedChannelId || connecting;
  const occupied = useMemo(() => channels
    .filter((c) => c.type === "voice")
    .map((channel) => ({ key: channel.id, channel, participants: channelParticipants[channel.id] ?? [] }))
    .filter((r) => r.participants.length > 0 || r.channel.id === connectedChannelId), [channels, channelParticipants, connectedChannelId]);
  const screenSharerIds = useMemo(() => new Set(screenSharers.map((s) => s.participantId)), [screenSharers]);
  const createButton = useCreateButtonAnimation(occupied.length === 0 || occupied.some((r) => r.participants.length >= 2));

  const onUserContextMenu = useCallback((e: React.MouseEvent, userId: string, username: string, roomId: string) => {
    onOverlay({ kind: "userMenu", x: e.clientX, y: e.clientY, userId, username, roomId });
  }, [onOverlay]);

  function join(room: Channel) {
    // Locked rooms are knocked on, unless we made the room or moderate the server.
    if (room.isLocked && room.creatorId !== selfId && !isOwnerOrAdmin) {
      gateway.send({ type: "room_knock", channelId: room.id });
      return;
    }
    selectChannel(room.id);
    useVoiceStore.getState().joinVoiceChannel(room.id);
  }

  function inviteDroppedMember(e: React.DragEvent, room: Channel) {
    setDropTargetRoomId(null);
    try {
      const { userId } = JSON.parse(e.dataTransfer.getData(MEMBER_DRAG_TYPE)) as { userId?: string };
      if (userId) api.inviteToRoom(serverId, room.id, userId).catch(() => {});
    } catch {
      // Not a member drag.
    }
  }

  async function createRoom() {
    const participants = useVoiceStore.getState().channelParticipants;
    const takenNames = new Set(channels
      .filter((c) => c.isRoom && ((participants[c.id]?.length ?? 0) > 0 || c.id === connectedChannelId))
      .map((c) => c.name));
    let n = 1;
    while (takenNames.has(`Room ${n}`)) n++;
    try {
      const room = await api.createRoom(serverId, `Room ${n}`);
      // Show it now rather than waiting for the room_created event.
      useChatStore.setState((s) => (s.channels.some((c) => c.id === room.id) ? s : { channels: [...s.channels, room] }));
      selectChannel(room.id);
      useVoiceStore.getState().joinVoiceChannel(room.id);
    } catch (err) {
      dbg("ui", "Failed to create room:", err);
    }
  }

  return (
    <div className="join-voice-section">
      <div className="voice-room-users-list">
        <AnimatedList
          items={occupied}
          duration={ROOM_ANIMATION_MS}
          renderItem={({ channel: room, participants }, state) => {
            const isExiting = state === "exiting";
            const isCurrent = connectedChannelId === room.id;
            // An exiting room keeps its detailed view so it doesn't collapse mid-animation.
            const showDetailed = !collapsedRooms.has(room.id) && (isExiting || inVoice);
            const groupClass = [
              "voice-room-group",
              isCurrent && "voice-room-current",
              dropTargetRoomId === room.id && "voice-room-drop-target",
              room.isLocked && "voice-room-locked",
            ].filter(Boolean).join(" ");
            return (
              <RoomWrapper
                key={room.id}
                className={`voice-room-group-wrapper ${isExiting ? "voice-room-exit" : state === "entering" ? "voice-room-enter" : ""}`}
                isExiting={isExiting}
              >
                <div
                  className={groupClass}
                  onClick={() => { if (!isExiting) join(room); }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!isExiting) onOverlay({ kind: "roomMenu", x: e.clientX, y: e.clientY, room });
                  }}
                  onDragOver={(e) => {
                    if (!e.dataTransfer.types.includes(MEMBER_DRAG_TYPE)) return;
                    e.preventDefault();
                    setDropTargetRoomId(room.id);
                  }}
                  onDragLeave={() => setDropTargetRoomId(null)}
                  onDrop={(e) => inviteDroppedMember(e, room)}
                >
                  <div className="voice-room-group-inner">
                    <div className="voice-room-group-header">
                      <button
                        className="voice-room-collapse-toggle"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleRoomCollapsed(room.id);
                        }}
                      >
                        <ChevronRight size={10} className={`voice-room-chevron ${collapsedRooms.has(room.id) ? "" : "voice-room-chevron-open"}`} />
                      </button>
                      <div className={`voice-room-group-label ${!isCurrent ? "voice-room-group-label-joinable" : ""}`}>
                        {renamingRoomId === room.id ? (
                          <RoomRenameInput channel={room} serverId={serverId} onDone={onRenameDone} />
                        ) : (
                          <span className="voice-room-group-name">{room.name}</span>
                        )}
                        <span className="voice-room-group-count">{participants.length}</span>
                        {(room.creatorId === selfId || isOwnerOrAdmin) && <LockToggleButton channel={room} serverId={serverId} />}
                      </div>
                    </div>
                    {showDetailed ? (
                      <div className="voice-room-detailed">
                        <AnimatedUserRows
                          participants={participants}
                          members={members}
                          roomId={room.id}
                          voiceParticipants={isCurrent ? voiceParticipants : null}
                          screenSharerIds={screenSharerIds}
                          onUserContextMenu={isOwnerOrAdmin ? onUserContextMenu : undefined}
                        />
                      </div>
                    ) : (
                      <CollapsedAvatars participants={participants} members={members} />
                    )}
                  </div>
                </div>
              </RoomWrapper>
            );
          }}
        />
      </div>

      {createButton.visible && (
        <div className={`create-room-btn-wrapper ${createButton.animation}`}>
          <button className="create-room-btn" onClick={createRoom}>
            <Plus size={14} />
            <span>Create Room</span>
          </button>
        </div>
      )}
    </div>
  );
}
