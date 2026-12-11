import { useEffect, useRef, type CSSProperties, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore, type ScreenShareInfo } from "@/stores/voice/index.js";
import { useScrollMore } from "@/hooks/useScrollMore.js";
import { glideFlow } from "@/lib/glideFlow.js";
import type { MemberWithUser } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import { StageFace } from "./StageFace.js";
import { StreamTile } from "./StreamTile.js";
import { STAGE_COLUMN, STAGE_GAP, STRIP_FACE, STRIP_GAP, useStageFit, useStripColumn } from "./stageLayout.js";

export interface CallParticipant extends VoiceUser {
  /** Announced by the gateway, not yet in the room. */
  connecting?: boolean;
}

interface FacesProps {
  participants: CallParticipant[];
  members: MemberWithUser[];
  screenSharerIds: Set<string>;
  /** Shows a sharer's stream on the stage (their screen mark). */
  onWatch: (participantId: string) => void;
  /** Whose stream is on the stage. */
  watchingId?: string;
}

interface VoiceStageProps extends FacesProps {
  /** A stream to show: the faces become a strip under it. */
  stream?: ScreenShareInfo;
}

/** Everyone's faces, at one size; the list they sit in is the caller's. */
function Faces({ participants, members, screenSharerIds, onWatch, watchingId, size }: FacesProps & { size: number }) {
  const { localIdentity, participantVolumes, setParticipantVolume } = useVoiceStore(useShallow((s) => ({
    localIdentity: s.localIdentity,
    participantVolumes: s.participantVolumes,
    setParticipantVolume: s.setParticipantVolume,
  })));
  return participants.map((user) => {
    const isLocal = user.userId === localIdentity;
    return (
      <li key={user.userId} className="call-stage-cell" data-glide="scale">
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
          watching={user.userId === watchingId}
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
 * Faces move as the call grid's tiles did, the way the sidebar's rooms do (src/lib/glideFlow.ts):
 * a new face fades in rising, a leaving one fades where it was, and the rest slide and resize to
 * their new places, counted within the stage since the list of faces re-centers.
 */
const useGlide = (ref: RefObject<HTMLElement | null>) => {
  useEffect(() => {
    const el = ref.current;
    return el ? glideFlow(el, { frame: "root" }) : undefined;
  }, [ref]);
};

/**
 * The stage: everyone's face on the page ground, no cards, sized to the headcount (stageLayout.ts)
 * and centered in the space, so 1 to 12 people fit the smallest window. Past that it scrolls and
 * fades at its foot.
 */
function StageFaces(props: FacesProps) {
  const ref = useRef<HTMLDivElement>(null);
  const { size, perRow } = useStageFit(ref, props.participants.length);
  const column = Math.max(size, STAGE_COLUMN);
  useScrollMore(ref);
  useGlide(ref);
  return (
    <div ref={ref} className="call-stage">
      <ul
        className="call-stage-faces"
        aria-label="People in the call"
        style={{ "--column": `${column}px`, maxWidth: perRow * column + (perRow - 1) * STAGE_GAP } as CSSProperties}
      >
        <Faces {...props} size={size} />
      </ul>
    </div>
  );
}

/**
 * Under a stream: one row of small faces, their columns narrowing to keep everyone in sight, then
 * sliding sideways (its end faded) past what fits.
 */
function StageStrip(props: FacesProps) {
  const ref = useRef<HTMLDivElement>(null);
  const column = useStripColumn(ref, props.participants.length);
  useScrollMore(ref, "x");
  useGlide(ref);
  return (
    <div ref={ref} className="call-stage-strip">
      <ul className="call-stage-faces" aria-label="People in the call" style={{ "--column": `${column}px`, gap: STRIP_GAP } as CSSProperties}>
        <Faces {...props} size={STRIP_FACE} />
      </ul>
    </div>
  );
}

/**
 * The voice tab's people. Alone on the tab they are the stage; while someone streams the stream
 * takes the stage, as large as it can be, and the faces become a strip under it, so everyone stays
 * in sight. Each face is a StageFace.
 */
export function VoiceStage({ stream, ...props }: VoiceStageProps) {
  if (!stream) return <StageFaces {...props} />;
  return (
    <div className="call-stage-with-stream">
      <div className="call-stage-stream">
        <StreamTile key={stream.identity} participantId={stream.participantId} identity={stream.identity} username={stream.username} isPinned />
      </div>
      <StageStrip {...props} watchingId={stream.participantId} />
    </div>
  );
}
