import { HeadphoneOff, MicOff, Volume2, VolumeX } from "lucide-react";
import { Avatar, Badge, IconButton, Popover, Slider } from "@/components/ui/index.js";
import { speakingLevelOf } from "./speakingLevel.js";

interface ParticipantTileProps {
  userId: string;
  username: string;
  image: string | null | undefined;
  isMuted: boolean;
  isDeafened: boolean;
  /** Announced by the gateway, not yet in the room. */
  connecting: boolean;
  /** Sharing their screen; the Live badge opens the stream. */
  streaming: boolean;
  onWatch?: () => void;
  /** How loud we hear them (0..2), for everyone but ourselves. */
  volume?: number;
  onVolumeChange?: (volume: number) => void;
  avatarSize: number;
}

/**
 * One person in the call: their avatar with a speaking ring that follows their measured level,
 * their name, and whether they are muted or deafened. The ring is the only thing that moves.
 */
export function ParticipantTile({
  userId, username, image, isMuted, isDeafened, connecting, streaming, onWatch, volume, onVolumeChange, avatarSize,
}: ParticipantTileProps) {
  const adjusted = volume !== undefined && Math.round(volume * 100) !== 100;
  const state = isDeafened ? "Deafened" : isMuted ? "Muted" : null;

  return (
    <div className="call-tile" data-connecting={connecting || undefined}>
      <div className="call-tile-avatar">
        <Avatar name={username} src={image} size={avatarSize} level={connecting ? undefined : speakingLevelOf(userId)} decorative />
      </div>

      <div className="call-tile-footer">
        <span className="call-tile-name">{username}</span>
        {connecting ? (
          <span className="call-tile-note">Connecting</span>
        ) : (
          state && (
            <span className="call-tile-state" role="img" aria-label={state} title={state}>
              {isDeafened ? <HeadphoneOff aria-hidden="true" /> : <MicOff aria-hidden="true" />}
            </span>
          )
        )}
      </div>

      {streaming && (
        <button type="button" className="call-tile-live" onClick={onWatch} aria-label={`Watch ${username}'s screen`}>
          <Badge tone="danger" variant="solid">Live</Badge>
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
            <div className="call-volume-popover">
              <span className="call-volume-label">Volume for {username}</span>
              <Slider
                aria-label={`Volume for ${username}`}
                min={0}
                max={200}
                step={5}
                value={Math.round(volume * 100)}
                onChange={(v) => onVolumeChange(v / 100)}
                showValue
                formatValue={(v) => `${v}%`}
              />
            </div>
          </Popover>
        </div>
      )}
    </div>
  );
}
