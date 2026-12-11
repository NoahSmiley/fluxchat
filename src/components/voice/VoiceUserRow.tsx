import { useState, memo, type MouseEvent, type ReactElement } from "react";
import { useShallow } from "zustand/react/shallow";
import { HeadphoneOff, MicOff, ScreenShare } from "lucide-react";
import type { MemberWithUser } from "@/types/shared.js";
import { useDisplayName } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { closeProfileCard, toggleProfile, useProfileCard } from "@/components/profile/cardStore.js";
import { Avatar, Tooltip } from "@/components/ui/index.js";
import { HoverVolumePanel, useHoverVolume } from "./HoverVolume.js";
import { speakingLevelOf } from "./speakingLevel.js";
import { watchStream } from "./watchActions.js";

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
 * server shows (their nickname there), and screen share, mute and deafen state.
 * - In the room you're in, pointing at someone else's row opens how loud you hear them beside it,
 *   and only that (a click on the face opens it too, as Enter or Space on it do); the name shows
 *   plain, whatever the volume. Your own row and someone still connecting show nothing.
 * - A click on the name opens their profile card beside the row; pointing never does.
 * - Their screen mark, in the room you're in, is Watch.
 * Memoized, and its props are plain values (the context menu is one callback for every row, told
 * whose row it was), so a room changing renders only the rows that changed.
 */
export const VoiceUserRow = memo(function VoiceUserRow({
  userId, username, image, member, live = true, connecting = false,
  isMuted, isDeafened, moderated, isStreaming, roomId, onContextMenu,
}: {
  userId: string;
  username: string;
  image?: string | null;
  member?: MemberWithUser;
  /** In the room you're connected to: speaking and mute state are known. */
  live?: boolean;
  /** Announced in the room you're in, not yet in the call. */
  connecting?: boolean;
  isMuted?: boolean;
  isDeafened?: boolean;
  /** The mute or deafen is a moderator's. */
  moderated?: boolean;
  isStreaming?: boolean;
  /** The room the row is in, for the context menu. */
  roomId: string;
  onContextMenu?: (e: MouseEvent, userId: string, username: string, roomId: string) => void;
}) {
  // The card and the volume open beside the whole row (past its state icons).
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  const { speaking, self, volume, setParticipantVolume } = useVoiceStore(useShallow((s) => ({
    speaking: live && s.speakingUserIds.has(userId),
    self: s.localIdentity === userId,
    volume: s.participantVolumes[userId] ?? 1,
    setParticipantVolume: s.setParticipantVolume,
  })));
  const name = useDisplayName(userId, username);
  const carded = useProfileCard((s) => !!rowEl && s.open?.anchor === rowEl);
  const adjustable = live && !self && !connecting;
  const hover = useHoverVolume(adjustable);
  const avatar = <Avatar name={name} src={image} size={24} level={live ? speakingLevelOf(userId) : undefined} decorative />;

  return (
    <div
      ref={setRowEl}
      className="voice-user"
      data-speaking={speaking || undefined}
      data-selected={carded || hover.opened ? "" : undefined}
      onPointerEnter={hover.enter}
      onPointerLeave={hover.leave}
      // A click in the room you're in also reaches the room's card, which opens the room; in
      // another room it stays here, so it never joins a call.
      onClick={(e) => {
        if (!live) e.stopPropagation();
      }}
      onContextMenu={onContextMenu ? (e) => {
        e.preventDefault();
        e.stopPropagation();
        hover.close();
        closeProfileCard();
        onContextMenu(e, userId, name, roomId);
      } : undefined}
    >
      {adjustable ? (
        <button
          type="button"
          className="voice-user-face"
          aria-label={`Volume for ${name}`}
          aria-haspopup="dialog"
          aria-expanded={!!hover.opened}
          onClick={hover.toggle}
        >
          {avatar}
        </button>
      ) : <span className="voice-user-face">{avatar}</span>}
      <button
        type="button"
        className="voice-user-name"
        aria-label={`${name}${isMuted ? ", muted" : ""}${isDeafened ? ", deafened" : ""}`}
        aria-haspopup={member ? "dialog" : undefined}
        aria-expanded={member ? carded : undefined}
        onClick={(e) => {
          hover.close();
          if (member) toggleProfile({ userId, anchor: rowEl ?? e.currentTarget, scope: "server", side: "right", align: "start", offset: 16 });
        }}
      >
        {name}
      </button>
      {(isStreaming || isMuted || isDeafened) && (
        <span className="voice-user-state">
          {isStreaming && (live && !self ? (
            <Tooltip content={`Watch ${name}'s screen`} describe={false}>
              <button
                type="button"
                className="voice-user-icon voice-user-live voice-user-watch"
                aria-label={`Watch ${name}'s screen`}
                onClick={(e) => {
                  // Watch opens the call itself, on Streams; the room's card would open it on Voice.
                  e.stopPropagation();
                  watchStream(userId);
                }}
              >
                <ScreenShare />
              </button>
            </Tooltip>
          ) : <StateIcon label="Sharing screen" className="voice-user-live"><ScreenShare /></StateIcon>)}
          {isMuted && <StateIcon label={moderated ? "Muted by a moderator" : "Muted"} className="voice-user-off"><MicOff /></StateIcon>}
          {isDeafened && <StateIcon label={moderated ? "Deafened by a moderator" : "Deafened"} className="voice-user-off"><HeadphoneOff /></StateIcon>}
        </span>
      )}
      {adjustable && (
        <HoverVolumePanel
          state={hover}
          anchor={rowEl}
          username={name}
          volume={volume}
          onChange={(v) => setParticipantVolume(userId, v)}
          side="right"
          align="center"
          offset={8}
        />
      )}
    </div>
  );
});
