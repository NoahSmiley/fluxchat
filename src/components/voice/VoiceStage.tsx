import { useRef, type CSSProperties } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useScrollMore } from "@/hooks/useScrollMore.js";
import type { MemberWithUser } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import { StageMotion } from "./callMotion.js";
import { StageFace } from "./StageFace.js";
import { STAGE_COLUMN, STAGE_GAP, useStageFit } from "./stageLayout.js";

export interface CallParticipant extends VoiceUser {
  /** Announced by the gateway, not yet in the room. */
  connecting?: boolean;
}

interface VoiceStageProps {
  participants: CallParticipant[];
  members: MemberWithUser[];
  screenSharerIds: Set<string>;
  /** Watches a sharer's stream (the Watch under their name). */
  onWatch: (participantId: string) => void;
  /** Whose stream we watch, if anyone's. */
  watchedId?: string | null;
}

/** Everyone's faces, at one size; the list they sit in is the caller's. */
function Faces({ participants, members, screenSharerIds, onWatch, watchedId, size }: VoiceStageProps & { size: number }) {
  const { localIdentity, participantVolumes, setParticipantVolume } = useVoiceStore(useShallow((s) => ({
    localIdentity: s.localIdentity,
    participantVolumes: s.participantVolumes,
    setParticipantVolume: s.setParticipantVolume,
  })));
  return participants.map((user) => {
    const isLocal = user.userId === localIdentity;
    return (
      <li key={user.userId} className="call-stage-cell" data-motion="face" data-motion-key={user.userId}>
        <StageFace
          userId={user.userId}
          username={user.username}
          image={members.find((m) => m.userId === user.userId)?.image}
          isSelf={isLocal}
          isMuted={user.isMuted}
          isDeafened={user.isDeafened}
          moderated={user.moderated}
          connecting={!!user.connecting}
          streaming={screenSharerIds.has(user.userId)}
          watched={user.userId === watchedId}
          onWatch={onWatch}
          volume={isLocal || user.connecting ? undefined : (participantVolumes[user.userId] ?? 1)}
          onVolumeChange={setParticipantVolume}
          size={size}
        />
      </li>
    );
  });
}

/**
 * The voice tab: always the stage of faces, on the page ground with no cards, sized to the
 * headcount (stageLayout.ts) and centered in the space, so 1 to 12 people fit the smallest window.
 * Past that it scrolls and fades at its foot. A stream never takes it over: a sharer's face carries
 * the screen mark, with Watch under their name, and watching happens on the Streams tab. Faces move
 * as people come and go (callMotion.tsx).
 */
export function VoiceStage(props: VoiceStageProps) {
  const ref = useRef<HTMLDivElement>(null);
  const { size, perRow } = useStageFit(ref, props.participants.length);
  const column = Math.max(size, STAGE_COLUMN);
  useScrollMore(ref);
  return (
    <StageMotion layout={props.participants.map((p) => p.userId).join(",")}>
      <div ref={ref} className="call-stage">
        <ul
          className="call-stage-faces"
          aria-label="People in the call"
          style={{ "--column": `${column}px`, maxWidth: perRow * column + (perRow - 1) * STAGE_GAP } as CSSProperties}
        >
          <Faces {...props} size={size} />
        </ul>
      </div>
    </StageMotion>
  );
}
