import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowUpRight, Gauge, Maximize2, Minimize2, Pin, PinOff } from "lucide-react";
import type { RemoteTrackPublication } from "livekit-client";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import { Badge, DropdownMenu, IconButton } from "@/components/ui/index.js";
import { nativeStreamSummary, PHASE_LABEL, streamPhase } from "./nativeStreamText.js";
import { OwnStreamPreview } from "./OwnStreamPreview.js";
import { useScreenShareVideo } from "./useScreenShareVideo.js";
import { formatVideoStats, useVideoStats } from "./useVideoStats.js";
import { hasLayers, loadViewQuality, saveViewQuality, VIEW_QUALITIES, type ViewQuality } from "./viewQuality.js";

function openScreenSharePopout() {
  import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("open_popout_window", { windowType: "screenshare" }))
    .catch(() => {});
}

interface StreamTileProps {
  /** The member sharing. */
  participantId: string;
  /** Who publishes it in the screen room: the member, or `<userId>-stream` (native). */
  identity: string;
  username: string;
  isPinned: boolean;
}

/** The pinned tile's controls: theatre mode, pop-out, unpin. */
function TileActions({ popout }: { popout: boolean }) {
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
      {popout && <IconButton size="sm" label="Pop out" icon={<ArrowUpRight />} tooltipSide="bottom" onClick={openScreenSharePopout} />}
      <IconButton size="sm" label="Unpin" icon={<PinOff />} tooltipSide="bottom" onClick={unpinScreenShare} />
    </>
  );
}

/**
 * Which layer of a stream to ask for (when it has several): Auto, Source, 1080p, 720p.
 * Remembered per sharer.
 */
export function ViewQualityMenu({ quality, onChange }: { quality: ViewQuality; onChange: (quality: ViewQuality) => void }) {
  return (
    <DropdownMenu
      aria-label="Stream quality"
      align="end"
      trigger={<IconButton size="sm" label="Stream quality" icon={<Gauge />} tooltipSide="bottom" />}
      items={[
        { type: "label", label: "Quality" },
        ...VIEW_QUALITIES.map((q) => ({ label: q.label, checked: q.value === quality, onClick: () => onChange(q.value) })),
      ]}
    />
  );
}

/** Our own native stream: a local picture of what we share (the webview doesn't watch it), its state and what it sends. */
function OwnStreamTile({ isPinned, participantId }: { isPinned: boolean; participantId: string }) {
  const { pinScreenShare, toggleTheatreMode } = useVoiceStore(useShallow((s) => ({
    pinScreenShare: s.pinScreenShare,
    toggleTheatreMode: s.toggleTheatreMode,
  })));
  const { engineState, encryption, stats, codec } = useGoLiveStore(useShallow((s) => ({
    engineState: s.engineState,
    encryption: s.encryption,
    stats: s.stats,
    codec: s.codec,
  })));
  const phase = streamPhase(engineState, encryption);
  const summary = nativeStreamSummary(stats, codec);

  if (!isPinned) {
    return (
      <button type="button" className="stream-tile stream-tile-thumb" onClick={() => pinScreenShare(participantId)} aria-label="Show your stream">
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
          <Badge tone={phase === "live" ? "danger" : "neutral"} variant={phase === "live" ? "solid" : undefined}>{PHASE_LABEL[phase]}</Badge>
          <span className="stream-tile-label">You</span>
        </span>
        <div className="stream-chip stream-tile-actions">
          {summary && <span className="stream-tile-stats">{summary}</span>}
          <TileActions popout={false} />
        </div>
      </div>
      <span className="stream-chip own-stream-note">Your preview updates every few seconds. Everyone else sees you live.</span>
    </div>
  );
}

/**
 * A shared screen. The pinned one is large, with its measured resolution, frame rate and codec
 * and its controls on hover; the others are thumbnails that pin on click. Our own native stream
 * shows a local preview instead of video.
 */
export function StreamTile({ participantId, identity, username, isPinned }: StreamTileProps) {
  const isLocal = useVoiceStore((s) => s.localIdentity === participantId);
  if (isLocal && identity !== participantId) return <OwnStreamTile isPinned={isPinned} participantId={participantId} />;
  return <VideoStreamTile participantId={participantId} identity={identity} username={username} isPinned={isPinned} isLocal={isLocal} />;
}

function VideoStreamTile({ participantId, identity, username, isPinned, isLocal }: StreamTileProps & { isLocal: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [quality, setQuality] = useState<ViewQuality>(() => loadViewQuality(participantId));
  const { room, pinScreenShare, toggleTheatreMode } = useVoiceStore(useShallow((s) => ({
    room: s.screenRoom ?? s.room,
    pinScreenShare: s.pinScreenShare,
    toggleTheatreMode: s.toggleTheatreMode,
  })));
  const publication = useScreenShareVideo(videoRef, room, identity, isPinned ? "full" : "preview", quality);
  const remote = !isLocal && publication ? publication as RemoteTrackPublication : null;
  const stats = useVideoStats(videoRef, isPinned, remote?.track ?? null);
  const name = isLocal ? "You" : username;
  const layered = !!remote && hasLayers(remote);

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
          {stats && (
            <span
              className="stream-tile-stats"
              title={stats.receiveMs !== undefined ? `${stats.receiveMs} ms in the jitter buffer and decoder` : undefined}
            >
              {formatVideoStats(stats)}
            </span>
          )}
          {layered && (
            <ViewQualityMenu
              quality={quality}
              onChange={(next) => {
                setQuality(next);
                saveViewQuality(participantId, next);
              }}
            />
          )}
          <TileActions popout />
        </div>
      </div>
    </div>
  );
}
