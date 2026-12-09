import { useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowUpRight, Maximize2, Minimize2, Pin, PinOff } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import { Badge, IconButton } from "@/components/ui/index.js";
import { PHASE_LABEL, streamPhase } from "./nativeStreamText.js";
import { OwnStreamPreview } from "./OwnStreamPreview.js";
import { useScreenShareVideo } from "./useScreenShareVideo.js";
import { formatVideoStats, useVideoStats, videoStatsDetail } from "./useVideoStats.js";

/**
 * Opens the pinned stream in its own window, titled after whose screen it is from the start (the
 * window keeps its title current as the pin changes).
 */
async function openScreenSharePopout(username: string) {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_popout_window", { windowType: "screenshare" });
    const { Window } = await import("@tauri-apps/api/window");
    await (await Window.getByLabel("popout-screenshare"))?.setTitle(`${username}'s screen`);
  } catch {
    // No desktop window here (tests), or it couldn't open.
  }
}

interface StreamTileProps {
  /** The member sharing. */
  participantId: string;
  /** Who publishes it in the screen room: the member, or `<userId>-stream` (native). */
  identity: string;
  username: string;
  isPinned: boolean;
}

/** The pinned tile's controls: theatre mode, pop-out (for someone else's stream), unpin. */
function TileActions({ popout }: { popout?: string }) {
  const { theatreMode, toggleTheatreMode, unpinScreenShare } = useVoiceStore(useShallow((s) => ({
    theatreMode: s.theatreMode,
    toggleTheatreMode: s.toggleTheatreMode,
    unpinScreenShare: s.unpinScreenShare,
  })));
  return (
    <>
      <IconButton
        size="sm"
        label={theatreMode ? "Exit theatre mode" : "Theatre mode"}
        icon={theatreMode ? <Minimize2 /> : <Maximize2 />}
        shortcut={theatreMode ? "Esc" : undefined}
        tooltipSide="bottom"
        onClick={toggleTheatreMode}
      />
      {popout && <IconButton size="sm" label="Pop out" icon={<ArrowUpRight />} tooltipSide="bottom" onClick={() => void openScreenSharePopout(popout)} />}
      <IconButton size="sm" label="Unpin" icon={<PinOff />} tooltipSide="bottom" onClick={unpinScreenShare} />
    </>
  );
}

/** Our own native stream: a local picture of what we share (the webview doesn't watch it), its state and what it sends. */
function OwnStreamTile({ isPinned, participantId }: { isPinned: boolean; participantId: string }) {
  const { pinScreenShare, toggleTheatreMode } = useVoiceStore(useShallow((s) => ({
    pinScreenShare: s.pinScreenShare,
    toggleTheatreMode: s.toggleTheatreMode,
  })));
  const { engineState, encryption } = useGoLiveStore(useShallow((s) => ({
    engineState: s.engineState,
    encryption: s.encryption,
  })));
  const phase = streamPhase(engineState, encryption);

  if (!isPinned) {
    return (
      <button type="button" className="stream-tile stream-tile-thumb" data-glide="" onClick={() => pinScreenShare(participantId)} aria-label="Show your stream">
        <OwnStreamPreview className="stream-tile-video" size={384} />
        <span className="stream-chip stream-tile-label">You</span>
        <span className="stream-tile-pin" aria-hidden="true"><Pin /></span>
      </button>
    );
  }
  return (
    <div className="stream-tile pinned own-stream" onDoubleClick={toggleTheatreMode}>
      <OwnStreamPreview className="stream-tile-video" size={1280} />
      <div className="stream-tile-top">
        <span className="stream-chip">
          <Badge tone={phase === "live" ? "accent" : "neutral"} variant={phase === "live" ? "solid" : undefined}>{PHASE_LABEL[phase]}</Badge>
          <span className="stream-tile-label">You</span>
        </span>
        {/* What the stream sends is in the stream bar below; this is only a picture of it. */}
        <div className="stream-chip stream-tile-actions">
          <TileActions />
        </div>
      </div>
      <span className="stream-chip own-stream-note">Preview, every 2 seconds. Viewers see you live.</span>
    </div>
  );
}

/**
 * A shared screen. The pinned one is large, with its measured resolution, frame rate and codec
 * and its controls on hover; the others are thumbnails that pin on click. Our own stream (always
 * the native one) shows a local preview instead of video.
 */
export function StreamTile({ participantId, identity, username, isPinned }: StreamTileProps) {
  const isLocal = useVoiceStore((s) => s.localIdentity === participantId);
  if (isLocal) return <OwnStreamTile isPinned={isPinned} participantId={participantId} />;
  return <VideoStreamTile participantId={participantId} identity={identity} username={username} isPinned={isPinned} />;
}

function VideoStreamTile({ participantId, identity, username: accountName, isPinned }: StreamTileProps) {
  // The name the server shows: their nickname there.
  const username = useDisplayName(participantId, accountName);
  const videoRef = useRef<HTMLVideoElement>(null);
  const { room, pinScreenShare, toggleTheatreMode } = useVoiceStore(useShallow((s) => ({
    room: s.screenRoom,
    pinScreenShare: s.pinScreenShare,
    toggleTheatreMode: s.toggleTheatreMode,
  })));
  const publication = useScreenShareVideo(videoRef, room, identity, isPinned ? "full" : "preview");
  const stats = useVideoStats(videoRef, isPinned, publication?.track ?? null);

  if (!isPinned) {
    return (
      <button type="button" className="stream-tile stream-tile-thumb" data-glide="" onClick={() => pinScreenShare(participantId)} aria-label={`Show ${username}'s screen`}>
        <video ref={videoRef} autoPlay playsInline muted className="stream-tile-video" />
        <span className="stream-chip stream-tile-label">{username}</span>
        <span className="stream-tile-pin" aria-hidden="true"><Pin /></span>
      </button>
    );
  }

  return (
    <div className="stream-tile pinned">
      <video ref={videoRef} autoPlay playsInline className="stream-tile-video" onDoubleClick={toggleTheatreMode} />
      <div className="stream-tile-top">
        <span className="stream-chip">
          <Badge tone="accent" variant="solid">Live</Badge>
          <span className="stream-tile-label">{username}</span>
        </span>
        <div className="stream-chip stream-tile-actions">
          {stats && (
            <span className="stream-tile-stats" title={videoStatsDetail(stats)}>
              {formatVideoStats(stats)}
            </span>
          )}
          <TileActions popout={username} />
        </div>
      </div>
    </div>
  );
}
