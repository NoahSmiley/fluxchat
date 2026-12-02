import { memo } from "react";
import { Lock, LockOpen } from "lucide-react";
import type { Channel, MemberWithUser, VoiceParticipant } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { playLockSound, playUnlockSound } from "@/lib/sounds.js";
import { avatarColor, ringClass, ringGradientStyle, bannerBackground } from "@/lib/avatarColor.js";
import { useChatStore } from "@/stores/chat/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { VoiceUserRow } from "@/components/voice/VoiceUserRow.js";

const LOCK_TOGGLE_DEBOUNCE_MS = 400;
const USER_ANIMATION_MS = 450;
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

export function CollapsedAvatars({ participants, members }: { participants: VoiceParticipant[]; members: MemberWithUser[] }) {
  return (
    <div className="voice-room-avatars">
      {participants.map((p) => {
        const member = members.find((m) => m.userId === p.userId);
        return (
          <span
            key={p.userId}
            className={`voice-room-avatar-ring ${ringClass(member?.ringStyle, member?.ringSpin, member?.role, false, member?.ringPatternSeed)}`}
            style={ringGradientStyle(member?.ringPatternSeed, member?.ringStyle)}
            title={p.username}
          >
            <span className="voice-room-avatar" style={{ background: member?.image ? "transparent" : avatarColor(p.username) }}>
              {member?.image ? <img src={member.image} alt={p.username} /> : p.username.charAt(0).toUpperCase()}
            </span>
          </span>
        );
      })}
    </div>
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
      autoFocus
      defaultValue={channel.name}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit(e.currentTarget.value.trim());
        else if (e.key === "Escape") onDone();
      }}
      onBlur={(e) => commit(e.target.value.trim())}
    />
  );
}

export function LockToggleButton({ channel, serverId }: { channel: Channel; serverId: string }) {
  return (
    <button
      className="room-lock-toggle visible"
      title={channel.isLocked ? "Unlock room" : "Lock room"}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        toggleRoomLock(channel.id, serverId);
      }}
    >
      {channel.isLocked ? <Lock size={14} /> : <LockOpen size={14} />}
    </button>
  );
}

/** Memoized: the room list re-renders on every voice update, and these rows animate. */
export const AnimatedUserRows = memo(function AnimatedUserRows({
  participants, members, roomId, voiceParticipants, screenSharerIds, onUserContextMenu,
}: {
  participants: VoiceParticipant[];
  members: MemberWithUser[];
  roomId: string;
  /** Live mute/deafen state, available only for the room we're connected to. */
  voiceParticipants: VoiceUser[] | null;
  screenSharerIds: Set<string>;
  onUserContextMenu?: (e: React.MouseEvent, userId: string, username: string, roomId: string) => void;
}) {
  return (
    <AnimatedList
      items={participants.map((p) => ({ key: p.userId, ...p }))}
      duration={USER_ANIMATION_MS}
      renderItem={(p, state) => {
        const member = members.find((m) => m.userId === p.userId);
        const voiceUser = voiceParticipants?.find((v) => v.userId === p.userId);
        return (
          <div
            key={p.userId}
            className={`voice-user-animated ${state === "exiting" ? "voice-user-exit" : state === "entering" ? "voice-user-enter" : ""}`}
          >
            <VoiceUserRow
              userId={p.userId}
              username={p.username}
              image={member?.image}
              member={member}
              banner={bannerBackground(member?.bannerCss, member?.bannerPatternSeed)}
              ringStyle={{ ...ringGradientStyle(member?.ringPatternSeed, member?.ringStyle) }}
              ringClassName={ringClass(member?.ringStyle, member?.ringSpin, member?.role, false, member?.ringPatternSeed)}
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
        );
      }}
    />
  );
});
