import { memo, useState, type CSSProperties } from "react";
import { HeadphoneOff, MicOff, ScreenShare } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { toggleProfile } from "@/components/profile/cardStore.js";
import { Avatar } from "@/components/ui/index.js";
import { HoverVolumePanel, useHoverVolume } from "./HoverVolume.js";
import { speakingLevelOf } from "./speakingLevel.js";

interface StageFaceProps {
  userId: string;
  username: string;
  image: string | null | undefined;
  /** You: your own muted mic shows in danger; everyone else's mute and deafen marks are muted gray. */
  isSelf: boolean;
  isMuted: boolean;
  isDeafened: boolean;
  /** The mute or deafen is a moderator's. */
  moderated?: boolean;
  /** Announced by the gateway, not yet in the room. */
  connecting: boolean;
  /** Sharing their screen: the sidebar's accent screen mark on the face's lower left. */
  streaming: boolean;
  /** We watch their stream, so it needs no Watch here. */
  watched?: boolean;
  /** Watch their stream (from the Watch under their name). */
  onWatch?: (userId: string) => void;
  /** How loud we hear them (0..2), for everyone but ourselves. */
  volume?: number;
  onVolumeChange?: (userId: string, volume: number) => void;
  /** The face's diameter, px. */
  size: number;
}

/**
 * One person on the stage: their face with the speaking ring, the name the server shows (their
 * nickname there) under it, and mute or deafen as a small disc on the face's lower right. The ring
 * is the only thing that moves.
 * - Pointing at someone (their face or name) opens how loud you hear them, under their name, and
 *   only that: never their profile card. A click on the face opens it too (Enter or Space on it
 *   from the keyboard), and a right-click opens it at the pointer. The name shows plain, whatever
 *   the volume.
 * - A click on the name opens their profile card beside the face. Your own face, and someone
 *   still connecting, have no volume and do nothing when pointed at.
 * - A sharer's face carries the screen mark; someone else's stream that you don't watch has Watch
 *   under their name.
 * Memoized (its callbacks are told whose face it is): someone joining or speaking renders only the
 * faces that changed.
 */
export const StageFace = memo(function StageFace({
  userId, username: accountName, image, isSelf, isMuted, isDeafened, moderated, connecting, streaming, watched = false, onWatch, volume, onVolumeChange, size,
}: StageFaceProps) {
  const username = useDisplayName(userId, accountName);
  const [personEl, setPersonEl] = useState<HTMLDivElement | null>(null);
  const [faceEl, setFaceEl] = useState<HTMLElement | null>(null);
  const adjustable = volume !== undefined && !!onVolumeChange;
  const hover = useHoverVolume(adjustable);
  const state = isDeafened ? "Deafened" : isMuted ? "Muted" : null;
  const said = state && moderated ? `${state} by a moderator` : state;
  const canWatch = streaming && !watched && !isSelf && !connecting && !!onWatch;

  const avatar = <Avatar name={username} src={image} size={size} level={connecting ? undefined : speakingLevelOf(userId)} decorative />;

  return (
    <div
      className="call-face"
      data-self={isSelf || undefined}
      data-connecting={connecting || undefined}
      style={{ "--face": `${size}px` } as CSSProperties}
    >
      {/* The face and name are what pointing opens the volume from; Watch under them is not, so
          reaching for Watch never brings the volume up over it. */}
      <div ref={setPersonEl} className="call-face-person" onPointerEnter={hover.enter} onPointerLeave={hover.leave}>
      <span className="call-face-avatar">
        {adjustable ? (
          <button
            ref={setFaceEl}
            type="button"
            className="call-face-button"
            aria-label={`Volume for ${username}`}
            aria-haspopup="dialog"
            aria-expanded={!!hover.opened}
            onClick={hover.toggle}
            onContextMenu={hover.atPointer}
          >
            {avatar}
          </button>
        ) : <span ref={setFaceEl} className="call-face-button">{avatar}</span>}
        {adjustable && (
          <HoverVolumePanel
            state={hover}
            anchor={personEl}
            username={username}
            volume={volume}
            onChange={(v) => onVolumeChange(userId, v)}
            // Under the name, so it stays in sight; above the face when Watch is under the name.
            side={canWatch ? "top" : "bottom"}
            align="center"
            offset={8}
          />
        )}
        {state && !connecting && (
          <span className="call-face-mark call-face-state" role="img" aria-label={said ?? undefined} title={said ?? undefined}>
            {isDeafened ? <HeadphoneOff aria-hidden="true" /> : <MicOff aria-hidden="true" />}
          </span>
        )}
        {streaming && (
          <span className="call-face-mark call-face-stream" role="img" aria-label="Sharing screen" title="Sharing screen">
            <ScreenShare aria-hidden="true" />
          </span>
        )}
      </span>

      <span className="call-face-caption">
        <button
          type="button"
          className="call-face-name profile-trigger"
          data-name=""
          aria-label={`${username}'s profile`}
          aria-haspopup="dialog"
          onClick={(e) => {
            hover.close();
            toggleProfile({ userId, anchor: faceEl ?? e.currentTarget, scope: "server", side: "right", align: "center" });
          }}
        >
          {username}
        </button>
      </span>
      </div>
      {connecting && <span className="call-face-note">Connecting</span>}
      {canWatch && (
        <button type="button" className="call-face-note call-face-watch" onClick={() => onWatch(userId)} aria-label={`Watch ${username}'s screen`}>
          Watch
        </button>
      )}
    </div>
  );
});
