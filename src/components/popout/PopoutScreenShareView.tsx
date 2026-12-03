import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Room, RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication } from "livekit-client";
import { Maximize, Minimize } from "lucide-react";
import { onStateUpdate, sendCommand } from "@/lib/broadcast.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { encryptedRoom, fromBase64 } from "@/stores/voice/e2ee.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { isTauri } from "@/lib/tauri.js";
import { Badge, IconButton, Spinner } from "@/components/ui/index.js";
import { requestStreamQuality } from "@/components/voice/useScreenShareVideo.js";
import { formatVideoStats, useVideoStats } from "@/components/voice/useVideoStats.js";

const CLOSE_AFTER_END_MS = 2000;

/** Where the viewer is: waiting for the main window, joining, showing the stream, or done. */
export type ViewerPhase = "waiting" | "connecting" | "live" | "ended" | "disconnected" | "failed";

const PHASE_TEXT: Record<Exclude<ViewerPhase, "live">, string> = {
  waiting: "Waiting for a screen share",
  connecting: "Connecting",
  ended: "Screen share ended",
  disconnected: "Disconnected",
  failed: "Could not connect to the stream",
};

function closeWindow() {
  import("@tauri-apps/api/window").then((m) => m.getCurrentWindow().close()).catch(() => {});
}

async function setWindowFullscreen(on: boolean) {
  if (isTauri) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setFullscreen(on);
  } else if (on) {
    await document.documentElement.requestFullscreen();
  } else if (document.fullscreenElement) {
    await document.exitFullscreen();
  }
}

/** Fills the window with the stream; Escape or the button leaves. */
function useFullscreen() {
  const [fullscreen, setFullscreen] = useState(false);
  const set = useCallback((on: boolean) => {
    setWindowFullscreen(on).then(() => setFullscreen(on)).catch((e) => dbg("voice", "Fullscreen failed", e));
  }, []);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") set(false);
    };
    // The browser leaves fullscreen on Escape by itself; follow it.
    const onChange = () => {
      if (!isTauri && !document.fullscreenElement) setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", onChange);
    };
  }, [fullscreen, set]);

  return [fullscreen, set] as const;
}

interface ScreenShareViewerProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  sharerName: string | null;
  phase: ViewerPhase;
}

/** The pop-out's viewer: who is sharing, live state and the measured video, and fullscreen. */
export function ScreenShareViewer({ videoRef, sharerName, phase }: ScreenShareViewerProps) {
  const [fullscreen, setFullscreen] = useFullscreen();
  const stats = useVideoStats(videoRef, phase === "live");
  const live = phase === "live";

  return (
    <div className="popout-viewer" data-fullscreen={fullscreen || undefined}>
      <header className="popout-viewer-bar">
        <div className="popout-viewer-title">
          {live && <Badge tone="danger" variant="solid">Live</Badge>}
          <span className="popout-viewer-name">{sharerName ? `${sharerName}'s screen` : "Screen share"}</span>
        </div>
        <div className="popout-viewer-end">
          {live && stats && <span className="popout-viewer-stats">{formatVideoStats(stats)}</span>}
          <IconButton
            label={fullscreen ? "Exit full screen" : "Full screen"}
            icon={fullscreen ? <Minimize /> : <Maximize />}
            shortcut={fullscreen ? "Esc" : undefined}
            tooltipSide="bottom"
            onClick={() => setFullscreen(!fullscreen)}
            disabled={!live && !fullscreen}
          />
        </div>
      </header>
      <div className="popout-viewer-stage" onDoubleClick={() => live && setFullscreen(!fullscreen)}>
        <video ref={videoRef} autoPlay playsInline className="popout-viewer-video" data-hidden={!live || undefined} />
        {!live && (
          <div className="popout-viewer-status" role="status">
            {(phase === "waiting" || phase === "connecting") && <Spinner size={16} />}
            <span>{PHASE_TEXT[phase]}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Pop-out window for the main window's pinned screen share. It joins the room on its own
 * connection as a viewer, since joining as the user would kick the main window out.
 */
export function PopoutScreenShareView() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [phase, setPhase] = useState<ViewerPhase>("waiting");
  const [sharerName, setSharerName] = useState<string | null>(null);

  useEffect(() => {
    let room: Room | null = null;
    // Screen share is end-to-end encrypted; the main window passes the senders' keys along.
    const keys = new FluxKeyProvider();
    const workers: Worker[] = [];
    let watching: { channelId: string; sharerId: string } | null = null;
    let connecting = false;
    let hasWatched = false;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;

    const show = (track: RemoteTrack, publication: RemoteTrackPublication) => {
      if (!videoRef.current) return;
      track.attach(videoRef.current);
      requestAnimationFrame(() => requestStreamQuality(publication, "full"));
      setPhase("live");
    };

    const disconnect = () => {
      room?.disconnect();
      room = null;
    };

    async function watch(channelId: string, sharerId: string) {
      connecting = true;
      watching = { channelId, sharerId };
      disconnect();
      setPhase("connecting");
      try {
        const { token, url, screenToken, screenUrl } = await api.getVoiceToken(channelId, { viewer: true });
        const next = new Room({ adaptiveStream: false, e2ee: encryptedRoom(keys, workers) });
        room = next;
        next
          .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
            if (participant.identity === sharerId && track.source === Track.Source.ScreenShare) show(track, publication);
          })
          .on(RoomEvent.TrackUnsubscribed, (track) => {
            if (track.source !== Track.Source.ScreenShare || !videoRef.current) return;
            track.detach(videoRef.current);
            setPhase("ended");
          })
          .on(RoomEvent.Disconnected, () => setPhase("disconnected"));
        await next.setE2EEEnabled(true);
        // Hybrid deployments carry screen share on the self-hosted room.
        await next.connect(screenUrl ?? url, screenToken ?? token);
        hasWatched = true;
        const publication = next.remoteParticipants.get(sharerId)?.getTrackPublication(Track.Source.ScreenShare);
        if (publication?.track) show(publication.track, publication);
      } catch (err) {
        setPhase("failed");
        dbg("voice", "Popout screen share connection failed", err);
      } finally {
        connecting = false;
      }
    }

    const stopListening = onStateUpdate((message) => {
      if (message.type === "screen-keys") {
        for (const { identity, index, key } of message.keys) void keys.setKey(identity, index, fromBase64(key));
        return;
      }
      if (message.type !== "voice-state") return;
      const { connectedChannelId: channelId, screenSharerParticipantId: sharerId, screenSharerUsername } = message;

      if (!channelId || !sharerId) {
        disconnect();
        watching = null;
        // Close once a stream we showed has ended, not while the main window is still starting up.
        if (hasWatched && !closeTimer) {
          setPhase("ended");
          closeTimer = setTimeout(closeWindow, CLOSE_AFTER_END_MS);
        }
        return;
      }

      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = null;
      setSharerName(screenSharerUsername);
      if (connecting || (watching?.channelId === channelId && watching.sharerId === sharerId)) return;
      void watch(channelId, sharerId);
    });
    sendCommand({ type: "request-state" });

    return () => {
      stopListening();
      if (closeTimer) clearTimeout(closeTimer);
      disconnect();
      for (const worker of workers) worker.terminate();
    };
  }, []);

  return <ScreenShareViewer videoRef={videoRef} sharerName={sharerName} phase={phase} />;
}
