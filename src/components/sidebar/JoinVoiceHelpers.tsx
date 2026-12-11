import { memo, useMemo, useRef, type ComponentProps } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Channel, MemberWithUser, VoiceParticipant } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { GLIDE_MS, HANDOFF } from "@/lib/glide.js";
import { namesById } from "@/lib/names.js";
import { nextRoomName, openRoomBlock, type OpenRoomBlock, type RoomOccupancy } from "@/lib/rooms.js";
import { playLockSound, playUnlockSound } from "@/lib/sounds.js";
import { Avatar } from "@/components/ui/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { AnimatedList, type ItemState } from "@/components/AnimatedList.js";
import { VoiceUserRow } from "@/components/voice/VoiceUserRow.js";

const LOCK_TOGGLE_DEBOUNCE_MS = 400;
/** How long a row, card or the voice panel stays after leaving: until its glide out (or the panel's handoff) is over. */
export const ROW_MOTION_MS = Math.max(GLIDE_MS, HANDOFF.duration) + 40;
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

/** The server's voice rooms with who is in them; you count as in the room you're connected to. */
function roomOccupancy(
  channels: Channel[],
  channelParticipants: Record<string, VoiceParticipant[]>,
  connectedChannelId: string | null,
  selfId: string,
): RoomOccupancy[] {
  return channels
    .filter((c) => c.type === "voice")
    .map((c) => {
      const userIds = (channelParticipants[c.id] ?? []).map((p) => p.userId);
      if (c.id === connectedChannelId && !userIds.includes(selfId)) userIds.push(selfId);
      return { id: c.id, name: c.name, isLocked: !!c.isLocked, userIds };
    });
}

function currentOpenRoomBlock(): OpenRoomBlock | null {
  const selfId = useAuthStore.getState().user?.id;
  if (!selfId) return null;
  const { channelParticipants, connectedChannelId } = useVoiceStore.getState();
  return openRoomBlock(roomOccupancy(useChatStore.getState().channels, channelParticipants, connectedChannelId, selfId), selfId);
}

/** Why you can't open a room right now (see src/lib/rooms.ts), or null when you can. */
export function useOpenRoomBlock(): OpenRoomBlock | null {
  const selfId = useAuthStore((s) => s.user?.id);
  const channels = useChatStore((s) => s.channels);
  const { channelParticipants, connectedChannelId } = useVoiceStore(useShallow((s) => ({
    channelParticipants: s.channelParticipants, connectedChannelId: s.connectedChannelId,
  })));
  return useMemo(
    () => (selfId ? openRoomBlock(roomOccupancy(channels, channelParticipants, connectedChannelId, selfId), selfId) : null),
    [channels, channelParticipants, connectedChannelId, selfId],
  );
}

let opening = false;

/** Opens a new room named "Room n" (the first free n) and joins it, if the room rules allow one. */
export async function createRoom(serverId: string) {
  if (opening || currentOpenRoomBlock()) return;
  const { channels, selectChannel } = useChatStore.getState();
  const { channelParticipants, connectedChannelId } = useVoiceStore.getState();
  const name = nextRoomName(channels
    .filter((c) => c.isRoom && ((channelParticipants[c.id]?.length ?? 0) > 0 || c.id === connectedChannelId))
    .map((c) => c.name));
  opening = true;
  try {
    const room = await api.createRoom(serverId, name);
    // Show it now rather than waiting for the room_created event.
    useChatStore.setState((s) => (s.channels.some((c) => c.id === room.id) ? s : { channels: [...s.channels, room] }));
    selectChannel(room.id);
    await useVoiceStore.getState().joinVoiceChannel(room.id);
  } catch (err) {
    dbg("ui", "Failed to create room:", err);
  } finally {
    opening = false;
  }
}

/** A collapsed room's people as overlapping faces. */
export function CollapsedAvatars({ participants, members }: { participants: VoiceParticipant[]; members: MemberWithUser[] }) {
  const shown = participants.slice(0, STACK_MAX);
  const more = participants.length - shown.length;
  return (
    <span className="room-stack" aria-hidden="true" data-glide="pop">
      {shown.map((p) => (
        <Avatar key={p.userId} name={namesById(members).get(p.userId) ?? p.username} src={members.find((m) => m.userId === p.userId)?.image} size={20} decorative />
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

type RowProps = ComponentProps<typeof VoiceUserRow>;

/** Rows equal field by field: the room list builds them afresh, from the same values. */
function sameRow(a: RowProps, b: RowProps): boolean {
  const keys = Object.keys(a) as (keyof RowProps)[];
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/**
 * A person's row in a room card. On its way out it shows what it showed last: whoever leaves
 * takes their live mute and deafen state with them, and their row shouldn't change as it slides out.
 * Renders again only when its row does: someone joining a room leaves everyone else's be.
 */
const PersonSlot = memo(function PersonSlot({ state, row }: { state: ItemState; row: RowProps }) {
  const shown = useRef(row);
  if (state !== "exiting") shown.current = row;
  return (
    <div className="glide-slot" data-state={state} data-glide="">
      <VoiceUserRow {...(state === "exiting" ? shown.current : row)} />
    </div>
  );
}, (a, b) => a.state === b.state && sameRow(a.row, b.row));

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
          <PersonSlot
            key={p.userId}
            state={state}
            row={{
              userId: p.userId,
              username: p.username,
              image: member?.image,
              member,
              live: !!voiceParticipants,
              connecting: !!voiceParticipants && !voiceUser,
              // A moderator's mute and deafen show in every room, from the gateway.
              isMuted: voiceUser?.isMuted || p.serverMuted,
              isDeafened: voiceUser?.isDeafened || p.serverDeafened,
              moderated: p.serverMuted || p.serverDeafened,
              isStreaming: screenSharerIds.has(p.userId),
              roomId,
              onContextMenu: onUserContextMenu,
            }}
          />
        );
      }}
    />
  );
});
