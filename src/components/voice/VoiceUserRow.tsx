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
 * Someone in a room, in the sidebar: their face (with a speaking ring in your room), name, and
 * mute, deafen and screen share state. Clicking opens their card.
 */
export const VoiceUserRow = memo(function VoiceUserRow({
  userId, username, image, member, live = true,
  isMuted, isDeafened, isStreaming, onContextMenu,
}: {
  userId: string;
  username: string;
  image?: string | null;
  member?: MemberWithUser;
  /** In the room you're connected to: speaking and mute state are known. */
  live?: boolean;
  isMuted?: boolean;
  isDeafened?: boolean;
  isStreaming?: boolean;
  onContextMenu?: (e: MouseEvent) => void;
}) {
  const [cardOpen, setCardOpen] = useState(false);
  // The card opens beside the whole row (past its state icons), not just the name.
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  const myUserId = useAuthStore((s) => s.user?.id);
  const speaking = useVoiceStore((s) => live && s.speakingUserIds.has(userId));
  const { onlineUsers, userStatuses, userActivities } = useChatStore(useShallow((s) => ({
    onlineUsers: s.onlineUsers, userStatuses: s.userStatuses, userActivities: s.userActivities,
  })));

  const row = (
    <button
      type="button"
      className="voice-user-main"
      aria-label={`${username}${isMuted ? ", muted" : ""}${isDeafened ? ", deafened" : ""}`}
      // A person's row opens their card. In the room you're in, the click also reaches the room's
      // card, which opens the room; in another room it stays here, so it never joins a call.
      onClick={(e) => { if (!live) e.stopPropagation(); }}
      onContextMenu={onContextMenu ? (e) => {
        setCardOpen(false);
        onContextMenu(e);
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
          <UserCard
            member={member}
            activity={userActivities[userId]}
            isOnline={onlineUsers.has(userId)}
            status={userStatuses[userId]}
            onDM={() => {
              setCardOpen(false);
              const dms = useDMStore.getState();
              dms.showDMs();
              dms.openDM(userId);
            }}
            onEditProfile={() => {
              setCardOpen(false);
              useUIStore.getState().openSettings();
            }}
            isSelf={userId === myUserId}
          />
        </Popover>
      ) : row}
      {(isStreaming || isMuted || isDeafened) && (
        <span className="voice-user-state">
          {isStreaming && <StateIcon label="Sharing screen" className="voice-user-live"><ScreenShare /></StateIcon>}
          {isMuted && <StateIcon label="Muted" className="voice-user-off"><MicOff /></StateIcon>}
          {isDeafened && <StateIcon label="Deafened" className="voice-user-off"><HeadphoneOff /></StateIcon>}
        </span>
      )}
    </div>
  );
});
