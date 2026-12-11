import { memo, useState, type CSSProperties, type MouseEvent } from "react";
import { HeadphoneOff, MicOff, ScreenShare } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { closeProfileCard, profileTrigger } from "@/components/profile/cardStore.js";
import { Avatar, Popover, type Rect } from "@/components/ui/index.js";
import { PersonVolume } from "./PersonVolume.js";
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
  /** Their stream is the one on the stage, so the mark only says so; otherwise it shows theirs. */
  watching?: boolean;
  onWatch?: (userId: string) => void;
  /** How loud we hear them (0..2), for everyone but ourselves. */
  volume?: number;
  onVolumeChange?: (userId: string, volume: number) => void;
  /** The face's diameter, px. */
  size: number;
}

/** Where the volume opens: under the face (a click) or at the pointer (a right-click). */
type VolumeAt = "face" | Rect;

/**
 * One person on the stage: their face with the speaking ring, the name the server shows (their
 * nickname there) under it, and mute or deafen as a small disc on the face's lower right. The ring
 * is the only thing that moves.
 * - A click on someone's face opens how loud you hear them, under their name (a right-click, as in
 *   the sidebar, opens it at the pointer); set to anything but 100%, the figure stays beside the
 *   name.
 * - Pointing at the face or the name opens their profile card beside the face; a click on the name
 *   pins it, as a click on any other face in the app does. Your own face, and someone still
 *   connecting, have no volume: a click there pins the card too.
 * - A sharer's screen mark shows their stream on the stage.
 * Memoized (its callbacks are told whose face it is): someone joining or speaking renders only the
 * faces that changed.
 */
export const StageFace = memo(function StageFace({
  userId, username: accountName, image, isSelf, isMuted, isDeafened, moderated, connecting, streaming, watching = false, onWatch, volume, onVolumeChange, size,
}: StageFaceProps) {
  const username = useDisplayName(userId, accountName);
  const [itemEl, setItemEl] = useState<HTMLDivElement | null>(null);
  const [faceEl, setFaceEl] = useState<HTMLButtonElement | null>(null);
  const [volumeAt, setVolumeAt] = useState<VolumeAt | null>(null);
  const adjustable = volume !== undefined && !!onVolumeChange;
  const percent = volume === undefined ? 100 : Math.round(volume * 100);
  const state = isDeafened ? "Deafened" : isMuted ? "Muted" : null;
  const said = state && moderated ? `${state} by a moderator` : state;
  // The card hangs beside the face, whether the face or the name opened it.
  const card = profileTrigger(userId, "server", { side: "right", align: "center", anchor: () => faceEl });

  const openVolumeAtPointer = (e: MouseEvent) => {
    e.preventDefault();
    closeProfileCard();
    setVolumeAt({ left: e.clientX, top: e.clientY, right: e.clientX, bottom: e.clientY });
  };

  const face = (
    <button
      ref={setFaceEl}
      type="button"
      className="call-face-button"
      aria-label={adjustable ? `Volume for ${username}` : `${username}'s profile`}
      onPointerEnter={card.onPointerEnter}
      onPointerLeave={card.onPointerLeave}
      // Someone's volume takes the click (the popover toggles it); the card waits for pointing.
      onClick={adjustable ? closeProfileCard : card.onClick}
      onContextMenu={adjustable ? openVolumeAtPointer : undefined}
    >
      <Avatar name={username} src={image} size={size} level={connecting ? undefined : speakingLevelOf(userId)} decorative />
    </button>
  );

  return (
    <div
      ref={setItemEl}
      className="call-face"
      data-self={isSelf || undefined}
      data-connecting={connecting || undefined}
      style={{ "--face": `${size}px` } as CSSProperties}
    >
      <span className="call-face-avatar">
        {adjustable ? (
          <Popover
            open={volumeAt !== null}
            onOpenChange={(open) => setVolumeAt(open ? "face" : null)}
            trigger={face}
            // Under the name, so it stays in sight; a right-click's at the pointer.
            anchor={volumeAt === "face" || volumeAt === null ? itemEl : volumeAt}
            side={volumeAt === "face" ? "bottom" : "right"}
            align={volumeAt === "face" ? "center" : "start"}
            offset={volumeAt === "face" ? 8 : 2}
            aria-label={`Volume for ${username}`}
          >
            <PersonVolume username={username} volume={volume} onChange={(v) => onVolumeChange(userId, v)} />
          </Popover>
        ) : face}
        {state && !connecting && (
          <span className="call-face-mark call-face-state" role="img" aria-label={said ?? undefined} title={said ?? undefined}>
            {isDeafened ? <HeadphoneOff aria-hidden="true" /> : <MicOff aria-hidden="true" />}
          </span>
        )}
        {streaming && (watching ? (
          <span className="call-face-mark call-face-stream" role="img" aria-label="Sharing screen" title="Sharing screen">
            <ScreenShare aria-hidden="true" />
          </span>
        ) : (
          <button type="button" className="call-face-mark call-face-stream" onClick={() => onWatch?.(userId)} aria-label={`Watch ${username}'s screen`} title={`Watch ${username}'s screen`}>
            <ScreenShare aria-hidden="true" />
          </button>
        ))}
      </span>

      <span className="call-face-caption">
        <button type="button" className="call-face-name profile-trigger" data-name="" aria-label={`${username}'s profile`} {...card}>
          {username}
        </button>
        {adjustable && percent !== 100 && (
          <span className="call-face-volume" title={`You hear ${username} at ${percent}%`}>{percent}%</span>
        )}
      </span>
      {connecting && <span className="call-face-note">Connecting</span>}
    </div>
  );
});
