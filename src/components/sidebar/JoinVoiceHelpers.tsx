import { memo } from "react";
import type { Channel, MemberWithUser, VoiceParticipant } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { playLockSound, playUnlockSound } from "@/lib/sounds.js";
import { Avatar } from "@/components/ui/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { VoiceUserRow } from "@/components/voice/VoiceUserRow.js";

const LOCK_TOGGLE_DEBOUNCE_MS = 400;
/** Rows joining or leaving fold in and out over --dur-3. */
export const ROW_MOTION_MS = 220;
/** A collapsed room shows this many faces, then a count. */
const STACK_MAX = 4;
const lastLockToggle = new Map<string, number>();

function setRoomLocked(roomId: string, isLocked: boolean) {
  useChatStore.setState((s) => ({ channels: s.channels.map((c) => (c.id === roomId ? { ...c, isLocked } : c)) }));
}

/** Optimistic, debounced lock toggle; reverted if the server refuses. */
export function toggleRoomLock(roomId: string, serverId: string) {
  const room = useChatStore.getState().channels.find((c) => c.id === roomId);
  const now = Date.now();
  if (!room || now - (lastLockToggle.get(roomId) ?? 0) < LOCK_TOGGLE_DEBOUNCE_MS) return;
  lastLockToggle.set(roomId, now);

  const locked = !room.isLocked;
  if (locked) playLockSound();
  else playUnlockSound();
  setRoomLocked(roomId, locked);
  api.updateChannel(serverId, roomId, { isLocked: locked }).catch((err) => {
    dbg("ui", "[lock] API failed:", err);
    setRoomLocked(roomId, !locked);
  });
}

/** Opens a new room named "Room n" (the first free n) and joins it. */
export async function createRoom(serverId: string) {
  const { channels, selectChannel } = useChatStore.getState();
  const { channelParticipants, connectedChannelId } = useVoiceStore.getState();
  const takenNames = new Set(channels
    .filter((c) => c.isRoom && ((channelParticipants[c.id]?.length ?? 0) > 0 || c.id === connectedChannelId))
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

/** A collapsed room's people as overlapping faces. */
export function CollapsedAvatars({ participants, members }: { participants: VoiceParticipant[]; members: MemberWithUser[] }) {
  const shown = participants.slice(0, STACK_MAX);
  const more = participants.length - shown.length;
  return (
    <span className="room-stack" aria-hidden="true">
      {shown.map((p) => (
        <Avatar key={p.userId} name={p.username} src={members.find((m) => m.userId === p.userId)?.image} size={20} decorative />
      ))}
      {more > 0 && <span className="room-stack-more tabular-nums">+{more}</span>}
    </span>
  );
}

export function RoomRenameInput({ channel, serverId, onDone }: { channel: Channel; serverId: string; onDone: () => void }) {
  function commit(name: string) {
    if (name && name !== channel.name) {
      api.updateChannel(serverId, channel.id, { name });
      useChatStore.setState((s) => ({ channels: s.channels.map((c) => (c.id === channel.id ? { ...c, name } : c)) }));
    }
    onDone();
  }

  return (
    <input
      className="room-rename-input"
      aria-label="Room name"
      autoFocus
      defaultValue={channel.name}
      onClick={(e) => e.stopPropagation()}
      onFocus={(e) => e.currentTarget.select()}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit(e.currentTarget.value.trim());
        else if (e.key === "Escape") onDone();
      }}
      onBlur={(e) => commit(e.target.value.trim())}
    />
  );
}

/** Memoized: the room list re-renders on every voice update, and these rows animate. */
export const AnimatedUserRows = memo(function AnimatedUserRows({
  participants, members, roomId, voiceParticipants, screenSharerIds, onUserContextMenu,
}: {
  participants: VoiceParticipant[];
  members: MemberWithUser[];
  roomId: string;
  /** Live mute/deafen state and speaking rings, available only for the room we're connected to. */
  voiceParticipants: VoiceUser[] | null;
  screenSharerIds: Set<string>;
  onUserContextMenu?: (e: React.MouseEvent, userId: string, username: string, roomId: string) => void;
}) {
  return (
    <AnimatedList
      items={participants.map((p) => ({ key: p.userId, ...p }))}
      duration={ROW_MOTION_MS}
      renderItem={(p, state) => {
        const member = members.find((m) => m.userId === p.userId);
        const voiceUser = voiceParticipants?.find((v) => v.userId === p.userId);
        return (
          <div key={p.userId} className="fold-slot" data-state={state}>
            <div className="fold-slot-clip">
              <VoiceUserRow
                userId={p.userId}
                username={p.username}
                image={member?.image}
                member={member}
                live={!!voiceParticipants}
                isMuted={voiceUser?.isMuted}
                isDeafened={voiceUser?.isDeafened}
                isStreaming={screenSharerIds.has(p.userId)}
                onContextMenu={onUserContextMenu && ((e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onUserContextMenu(e, p.userId, p.username, roomId);
                })}
              />
            </div>
          </div>
        );
      }}
    />
  );
});
