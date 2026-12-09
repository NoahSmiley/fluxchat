import { useState, memo, type MouseEvent, type ReactElement } from "react";
import { useShallow } from "zustand/react/shallow";
import { HeadphoneOff, MicOff, ScreenShare } from "lucide-react";
import type { MemberWithUser } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useUIStore } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { UserCard } from "@/components/sidebar/MemberList.js";
import { Avatar, Popover, Tooltip } from "@/components/ui/index.js";
import { speakingLevelOf } from "./speakingLevel.js";

/** A state icon with its name on hover. */
function StateIcon({ label, className, children }: { label: string; className: string; children: ReactElement }) {
  return (
    <Tooltip content={label} describe={false}>
      <span className={`voice-user-icon ${className}`} role="img" aria-label={label}>{children}</span>
    </Tooltip>
  );
}

/**
 * Someone's profile card, opened from their row. Mounted only while open, so the row itself
 * follows nobody's presence: the card reads theirs.
 */
function VoiceUserCard({ member, userId, close }: { member: MemberWithUser; userId: string; close: () => void }) {
  const myUserId = useAuthStore((s) => s.user?.id);
  const { activity, isOnline, status } = useChatStore(useShallow((s) => ({
    activity: s.userActivities[userId], isOnline: s.onlineUsers.has(userId), status: s.userStatuses[userId],
  })));
  return (
    <UserCard
      member={member}
      activity={activity}
      isOnline={isOnline}
      status={status}
      onDM={() => {
        close();
        const dms = useDMStore.getState();
        dms.showDMs();
        dms.openDM(userId);
      }}
      onEditProfile={() => {
        close();
        useUIStore.getState().openSettings();
      }}
      isSelf={userId === myUserId}
    />
  );
}

/**
 * Someone in a room, in the sidebar: their face (with a speaking ring in your room), name, and
 * mute, deafen and screen share state. Clicking opens their card. Memoized, and its props are
 * plain values (the context menu is one callback for every row, told whose row it was), so a room
 * changing renders only the rows that changed.
 */
export const VoiceUserRow = memo(function VoiceUserRow({
  userId, username, image, member, live = true,
  isMuted, isDeafened, moderated, isStreaming, roomId, onContextMenu,
}: {
  userId: string;
  username: string;
  image?: string | null;
  member?: MemberWithUser;
  /** In the room you're connected to: speaking and mute state are known. */
  live?: boolean;
  isMuted?: boolean;
  isDeafened?: boolean;
  /** The mute or deafen is a moderator's. */
  moderated?: boolean;
  isStreaming?: boolean;
  /** The room the row is in, for the context menu. */
  roomId: string;
  onContextMenu?: (e: MouseEvent, userId: string, username: string, roomId: string) => void;
}) {
  const [cardOpen, setCardOpen] = useState(false);
  // The card opens beside the whole row (past its state icons), not just the name.
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  const speaking = useVoiceStore((s) => live && s.speakingUserIds.has(userId));

  const row = (
    <button
      type="button"
      className="voice-user-main"
      aria-label={`${username}${isMuted ? ", muted" : ""}${isDeafened ? ", deafened" : ""}`}
      // A person's row opens their card. In the room you're in, the click also reaches the room's
      // card, which opens the room; in another room it stays here, so it never joins a call.
      onClick={(e) => { if (!live) e.stopPropagation(); }}
      onContextMenu={onContextMenu ? (e) => {
        e.preventDefault();
        e.stopPropagation();
        setCardOpen(false);
        onContextMenu(e, userId, username, roomId);
      } : undefined}
    >
      <Avatar name={username} src={image} size={24} level={live ? speakingLevelOf(userId) : undefined} decorative />
      <span className="voice-user-name">{username}</span>
    </button>
  );

  return (
    <div ref={setRowEl} className="voice-user" data-speaking={speaking || undefined} data-selected={cardOpen || undefined}>
      {member ? (
        <Popover
          trigger={row}
          anchor={rowEl}
          open={cardOpen}
          onOpenChange={setCardOpen}
          side="right"
          align="start"
          offset={16}
          flush
          aria-label={`${username}'s profile`}
        >
          <VoiceUserCard member={member} userId={userId} close={() => setCardOpen(false)} />
        </Popover>
      ) : row}
      {(isStreaming || isMuted || isDeafened) && (
        <span className="voice-user-state">
          {isStreaming && <StateIcon label="Sharing screen" className="voice-user-live"><ScreenShare /></StateIcon>}
          {isMuted && <StateIcon label={moderated ? "Muted by a moderator" : "Muted"} className="voice-user-off"><MicOff /></StateIcon>}
          {isDeafened && <StateIcon label={moderated ? "Deafened by a moderator" : "Deafened"} className="voice-user-off"><HeadphoneOff /></StateIcon>}
        </span>
      )}
    </div>
  );
});
