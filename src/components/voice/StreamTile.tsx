import { useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowUpRight, Maximize2, Minimize2, Pin, PinOff } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { Badge, IconButton } from "@/components/ui/index.js";
import { useScreenShareVideo } from "./useScreenShareVideo.js";
import { formatVideoStats, useVideoStats } from "./useVideoStats.js";

function openScreenSharePopout() {
  import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("open_popout_window", { windowType: "screenshare" }))
    .catch(() => {});
}

interface StreamTileProps {
  participantId: string;
  username: string;
  isPinned: boolean;
}

/**
 * A shared screen. The pinned one is large, with its measured resolution and frame rate and its
 * controls on hover; the others are thumbnails that pin on click.
 */
export function StreamTile({ participantId, username, isPinned }: StreamTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const { room, isLocal, pinScreenShare, unpinScreenShare, toggleTheatreMode, theatreMode } = useVoiceStore(useShallow((s) => ({
    room: s.screenRoom ?? s.room,
    isLocal: s.localIdentity === participantId,
    pinScreenShare: s.pinScreenShare,
    unpinScreenShare: s.unpinScreenShare,
    toggleTheatreMode: s.toggleTheatreMode,
    theatreMode: s.theatreMode,
  })));
  useScreenShareVideo(videoRef, room, participantId, isPinned ? "full" : "preview");
  const stats = useVideoStats(videoRef, isPinned);
  const name = isLocal ? "You" : username;

  if (!isPinned) {
    return (
      <button type="button" className="stream-tile stream-tile-thumb" onClick={() => pinScreenShare(participantId)} aria-label={isLocal ? "Show your screen" : `Show ${username}'s screen`}>
        <video ref={videoRef} autoPlay playsInline muted className="stream-tile-video" />
        <span className="stream-chip stream-tile-label">{name}</span>
        <span className="stream-tile-pin" aria-hidden="true"><Pin /></span>
      </button>
    );
  }

  return (
    <div className="stream-tile pinned">
      <video ref={videoRef} autoPlay playsInline className="stream-tile-video" onDoubleClick={toggleTheatreMode} />
      <div className="stream-tile-top">
        <span className="stream-chip">
          <Badge tone="danger" variant="solid">Live</Badge>
          <span className="stream-tile-label">{name}</span>
        </span>
        <div className="stream-chip stream-tile-actions">
          {stats && <span className="stream-tile-stats">{formatVideoStats(stats)}</span>}
          <IconButton
            size="sm"
            label={theatreMode ? "Exit theatre mode" : "Theatre mode"}
            icon={theatreMode ? <Minimize2 /> : <Maximize2 />}
            shortcut={theatreMode ? "Esc" : undefined}
            tooltipSide="bottom"
            onClick={toggleTheatreMode}
          />
          <IconButton size="sm" label="Pop out" icon={<ArrowUpRight />} tooltipSide="bottom" onClick={openScreenSharePopout} />
          <IconButton size="sm" label="Unpin" icon={<PinOff />} tooltipSide="bottom" onClick={unpinScreenShare} />
        </div>
      </div>
    </div>
  );
}
