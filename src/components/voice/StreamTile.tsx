import { useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowUpRight, Maximize2, Minimize2, X } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import { Badge, IconButton } from "@/components/ui/index.js";
import { PHASE_LABEL, streamPhase } from "./nativeStreamText.js";
import { OwnStreamPreview } from "./OwnStreamPreview.js";
import { useScreenShareVideo } from "./useScreenShareVideo.js";
import { STREAM_VOLUME_DEFAULT } from "@/stores/voice/settings.js";
import { StreamVolume } from "./StreamVolume.js";
import { useStreamReadout } from "./useStreamReadout.js";
import { formatVideoStats, useVideoStats, videoStatsDetail } from "./useVideoStats.js";
import { popOutStream, stopWatching } from "./watchActions.js";

interface StreamTileProps {
  /** The member sharing. */
  participantId: string;
  /** Who publishes it in the screen room: the member, or `<userId>-stream` (native). */
  identity: string;
  username: string;
}

/** The watched stream's own volume and mute, kept per streamer (the call's volume is over it). */
export function WatchedStreamVolume({ participantId, name, side }: { participantId: string; name: string; side?: "top" | "bottom" }) {
  const { level, setStreamVolume, setStreamMuted } = useVoiceStore(useShallow((s) => ({
    level: s.streamVolumes[participantId] ?? STREAM_VOLUME_DEFAULT,
    setStreamVolume: s.setStreamVolume,
    setStreamMuted: s.setStreamMuted,
  })));
  return (
    <StreamVolume
      name={name}
      volume={level.volume}
      muted={level.muted}
      side={side}
      onVolume={(v) => setStreamVolume(participantId, v)}
      onMuted={(m) => setStreamMuted(participantId, m)}
    />
  );
}

/** The watched stream's controls: theatre mode, its own window (someone else's stream), Stop watching. */
function TileActions({ popout }: { popout?: string }) {
  const { theatreMode, toggleTheatreMode } = useVoiceStore(useShallow((s) => ({
    theatreMode: s.theatreMode,
    toggleTheatreMode: s.toggleTheatreMode,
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
      {popout && <IconButton size="sm" label="Pop out" icon={<ArrowUpRight />} tooltipSide="bottom" onClick={() => void popOutStream(popout)} />}
      <IconButton size="sm" label="Stop watching" icon={<X />} tooltipSide="bottom" onClick={stopWatching} />
    </>
  );
}

/** Our own native stream, watched: a local picture of what we share (nothing of the stream is received), and its state. */
function OwnStreamTile() {
  const toggleTheatreMode = useVoiceStore((s) => s.toggleTheatreMode);
  const { engineState, encryption } = useGoLiveStore(useShallow((s) => ({
    engineState: s.engineState,
    encryption: s.encryption,
  })));
  const phase = streamPhase(engineState, encryption);
  return (
    <div className="stream-tile own-stream" onDoubleClick={toggleTheatreMode}>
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
 * The stream you watch, as large as the Streams tab allows, with its measured resolution, frame
 * rate and codec and its controls on hover. Your own stream shows a local preview instead of video.
 */
export function StreamTile({ participantId, identity, username }: StreamTileProps) {
  const isLocal = useVoiceStore((s) => s.localIdentity === participantId);
  if (isLocal) return <OwnStreamTile />;
  return <VideoStreamTile participantId={participantId} identity={identity} username={username} />;
}

function VideoStreamTile({ participantId, identity, username: accountName }: StreamTileProps) {
  // The name the server shows: their nickname there.
  const username = useDisplayName(participantId, accountName);
  const videoRef = useRef<HTMLVideoElement>(null);
  const { room, toggleTheatreMode } = useVoiceStore(useShallow((s) => ({
    room: s.screenRoom,
    toggleTheatreMode: s.toggleTheatreMode,
  })));
  const publication = useScreenShareVideo(videoRef, room, identity);
  const stats = useVideoStats(videoRef, true, publication?.track ?? null);
  const target = useStreamReadout(room, participantId, stats);

  return (
    <div className="stream-tile">
      <video ref={videoRef} autoPlay playsInline className="stream-tile-video" onDoubleClick={toggleTheatreMode} />
      <div className="stream-tile-top">
        <span className="stream-chip">
          <Badge tone="accent" variant="solid">Live</Badge>
          <span className="stream-tile-label">{username}</span>
        </span>
        <div className="stream-chip stream-tile-actions">
          {stats && (
            <span className="stream-tile-stats" title={videoStatsDetail(stats, target)}>
              {formatVideoStats(stats, target)}
            </span>
          )}
          <WatchedStreamVolume participantId={participantId} name={username} />
          <TileActions popout={username} />
        </div>
      </div>
    </div>
  );
}
