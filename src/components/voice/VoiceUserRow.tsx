import { useState, memo, type MouseEvent, type ReactElement } from "react";
import { HeadphoneOff, MicOff, ScreenShare } from "lucide-react";
import type { MemberWithUser } from "@/types/shared.js";
import { useDisplayName } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { closeProfileCard, profileTrigger, useProfileCard } from "@/components/profile/cardStore.js";
import { Avatar, Tooltip } from "@/components/ui/index.js";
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
 * Someone in a room, in the sidebar: their face (with a speaking ring in your room), the name the
 * server shows (their nickname there), and mute, deafen and screen share state. Pointing at it
 * opens their profile card beside the row, and a click pins it. Memoized, and its props are plain
 * values (the context menu is one callback for every row, told whose row it was), so a room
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
  // The card opens beside the whole row (past its state icons), not just the name.
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  const speaking = useVoiceStore((s) => live && s.speakingUserIds.has(userId));
  const name = useDisplayName(userId, username);
  const carded = useProfileCard((s) => !!rowEl && s.open?.anchor === rowEl);
  const card = member ? profileTrigger(userId, "server", { side: "right", align: "start", offset: 16, anchor: () => rowEl }) : {};

  return (
    <div ref={setRowEl} className="voice-user" data-speaking={speaking || undefined} data-selected={carded || undefined}>
      <button
        type="button"
        className="voice-user-main"
        aria-label={`${name}${isMuted ? ", muted" : ""}${isDeafened ? ", deafened" : ""}`}
        aria-haspopup={member ? "dialog" : undefined}
        aria-expanded={member ? carded : undefined}
        {...card}
        // A person's row opens their card. In the room you're in, the click also reaches the room's
        // card, which opens the room; in another room it stays here, so it never joins a call.
        onClick={(e) => {
          if (!live) e.stopPropagation();
          card.onClick?.(e);
        }}
        onContextMenu={onContextMenu ? (e) => {
          e.preventDefault();
          e.stopPropagation();
          closeProfileCard();
          onContextMenu(e, userId, name, roomId);
        } : undefined}
      >
        <Avatar name={name} src={image} size={24} level={live ? speakingLevelOf(userId) : undefined} decorative />
        <span className="voice-user-name">{name}</span>
      </button>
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
