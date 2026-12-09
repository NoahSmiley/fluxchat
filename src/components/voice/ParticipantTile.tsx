import { memo } from "react";
import { HeadphoneOff, MicOff, Volume2, VolumeX } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { profileTrigger } from "@/components/profile/cardStore.js";
import { Avatar, Badge, IconButton, Popover } from "@/components/ui/index.js";
import { PersonVolume } from "./PersonVolume.js";
import { speakingLevelOf } from "./speakingLevel.js";

interface ParticipantTileProps {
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
  /** Sharing their screen; the Live badge opens the stream. */
  streaming: boolean;
  onWatch?: (userId: string) => void;
  /** How loud we hear them (0..2), for everyone but ourselves. */
  volume?: number;
  onVolumeChange?: (userId: string, volume: number) => void;
  avatarSize: number;
}

/**
 * One person in the call: their avatar with a speaking ring that follows their measured level,
 * the name the server shows (their nickname there), and whether they are muted or deafened. The
 * ring is the only thing that moves. Pointing at the avatar opens their profile card; a click pins
 * it. Memoized (its callbacks are told whose tile it is): someone joining or speaking renders only
 * the tiles that changed.
 */
export const ParticipantTile = memo(function ParticipantTile({
  userId, username: accountName, image, isSelf, isMuted, isDeafened, moderated, connecting, streaming, onWatch, volume, onVolumeChange, avatarSize,
}: ParticipantTileProps) {
  const username = useDisplayName(userId, accountName);
  const adjusted = volume !== undefined && Math.round(volume * 100) !== 100;
  const state = isDeafened ? "Deafened" : isMuted ? "Muted" : null;
  const said = state && moderated ? `${state} by a moderator` : state;

  return (
    <div className="call-tile" data-self={isSelf || undefined} data-connecting={connecting || undefined}>
      <button
        type="button"
        className="call-tile-avatar profile-trigger"
        aria-label={`${username}'s profile`}
        {...profileTrigger(userId, "server", { side: "right", align: "center" })}
      >
        <Avatar name={username} src={image} size={avatarSize} level={connecting ? undefined : speakingLevelOf(userId)} decorative />
      </button>

      <div className="call-tile-footer">
        <span className="call-tile-name">{username}</span>
        {connecting ? (
          <span className="call-tile-note">Connecting</span>
        ) : (
          state && (
            <span className="call-tile-state" role="img" aria-label={said ?? undefined} title={said ?? undefined}>
              {isDeafened ? <HeadphoneOff aria-hidden="true" /> : <MicOff aria-hidden="true" />}
            </span>
          )
        )}
      </div>

      {streaming && (
        <button type="button" className="call-tile-live" onClick={() => onWatch?.(userId)} aria-label={`Watch ${username}'s screen`}>
          <Badge tone="accent" variant="solid">Live</Badge>
        </button>
      )}

      {volume !== undefined && onVolumeChange && (
        <div className="call-tile-volume" data-adjusted={adjusted || undefined}>
          {adjusted && <span className="call-tile-volume-value">{Math.round(volume * 100)}%</span>}
          <Popover
            side="bottom"
            align="end"
            aria-label={`Volume for ${username}`}
            trigger={
              <IconButton
                size="sm"
                label={`Volume for ${username}`}
                icon={volume === 0 ? <VolumeX /> : <Volume2 />}
                tooltipSide="bottom"
              />
            }
          >
            <PersonVolume username={username} volume={volume} onChange={(v) => onVolumeChange(userId, v)} />
          </Popover>
        </div>
      )}
    </div>
  );
});
