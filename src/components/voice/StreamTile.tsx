import { useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowUpRight, Pin, PinOff, Maximize2, Minimize2 } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useScreenShareVideo } from "./useScreenShareVideo.js";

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

export function StreamTile({ participantId, username, isPinned }: StreamTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const { room, pinScreenShare, unpinScreenShare, toggleTheatreMode, theatreMode } = useVoiceStore(useShallow((s) => ({
    room: s.screenRoom ?? s.room,
    pinScreenShare: s.pinScreenShare,
    unpinScreenShare: s.unpinScreenShare,
    toggleTheatreMode: s.toggleTheatreMode,
    theatreMode: s.theatreMode,
  })));
  useScreenShareVideo(videoRef, room, participantId, "full");

  return (
    <div className={`stream-tile ${isPinned ? "pinned" : ""}`}>
      <video ref={videoRef} autoPlay playsInline className="stream-tile-video" />

      <div className="stream-tile-bottom-bar">
        <span className="stream-tile-label">{username}'s screen</span>
        <div className="stream-tile-actions">
          {isPinned ? (
            <>
              <button className="stream-tile-btn" onClick={toggleTheatreMode} title={theatreMode ? "Exit Theatre Mode" : "Theatre Mode"}>
                {theatreMode ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
              <button className="stream-tile-btn" onClick={openScreenSharePopout} title="Pop out">
                <ArrowUpRight size={14} />
              </button>
              <button className="stream-tile-btn" onClick={unpinScreenShare} title="Unpin">
                <PinOff size={14} />
              </button>
            </>
          ) : (
            <button className="stream-tile-btn" onClick={() => pinScreenShare(participantId)} title="Pin as main">
              <Pin size={14} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
