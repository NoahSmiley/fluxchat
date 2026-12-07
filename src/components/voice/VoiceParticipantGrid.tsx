import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useScrollMore } from "@/hooks/useScrollMore.js";
import { glideFlow } from "@/lib/glideFlow.js";
import type { MemberWithUser } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import { ParticipantTile } from "./ParticipantTile.js";
import { avatarSizeFor, TILE_GAP, useTileLayout } from "./tileLayout.js";

export interface CallParticipant extends VoiceUser {
  /** Announced by the gateway, not yet in the room. */
  connecting?: boolean;
}

interface VoiceParticipantGridProps {
  participants: CallParticipant[];
  members: MemberWithUser[];
  screenSharerIds: Set<string>;
  /** Opens a sharer's stream (their tile's Live badge). */
  onWatch: (participantId: string) => void;
}

/**
 * Everyone in the call as equal tiles, sized to fill the view: one large tile alone, a dozen at
 * once in a large window. When they don't all fit, the grid scrolls and fades at its foot. As
 * people come and go the tiles move the way the sidebar's rooms do (src/lib/glideFlow.ts): a new
 * tile fades in rising, a leaving one fades where it was, and the rest slide and resize to their
 * new places, counted within the grid since the list of tiles re-centers.
 */
export function VoiceParticipantGrid({ participants, members, screenSharerIds, onWatch }: VoiceParticipantGridProps) {
  const { localIdentity, participantVolumes, setParticipantVolume } = useVoiceStore(useShallow((s) => ({
    localIdentity: s.localIdentity,
    participantVolumes: s.participantVolumes,
    setParticipantVolume: s.setParticipantVolume,
  })));
  const gridRef = useRef<HTMLDivElement>(null);
  const { columns, tileWidth, tileHeight } = useTileLayout(gridRef, participants.length);
  const avatarSize = avatarSizeFor(tileWidth);
  useScrollMore(gridRef);
  useEffect(() => {
    const grid = gridRef.current;
    return grid ? glideFlow(grid, { frame: "root" }) : undefined;
  }, []);

  return (
    <div ref={gridRef} className="call-grid">
      <ul
        className="call-grid-tiles"
        aria-label="People in the call"
        style={{
          "--tile-width": `${tileWidth}px`,
          "--tile-height": `${tileHeight}px`,
          "--tile-gap": `${TILE_GAP}px`,
          maxWidth: columns * tileWidth + (columns - 1) * TILE_GAP,
        }}
      >
        {participants.map((user) => {
          const isLocal = user.userId === localIdentity;
          return (
            <li key={user.userId} className="call-grid-cell" data-glide="scale">
              <ParticipantTile
                userId={user.userId}
                username={user.username}
                image={members.find((m) => m.userId === user.userId)?.image}
                isSelf={isLocal}
                isMuted={user.isMuted}
                isDeafened={user.isDeafened}
                connecting={!!user.connecting}
                streaming={screenSharerIds.has(user.userId)}
                onWatch={() => onWatch(user.userId)}
                volume={isLocal || user.connecting ? undefined : (participantVolumes[user.userId] ?? 1)}
                onVolumeChange={(volume) => setParticipantVolume(user.userId, volume)}
                avatarSize={avatarSize}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
