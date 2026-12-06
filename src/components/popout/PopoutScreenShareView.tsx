import { useCallback, useEffect, useRef, useState } from "react";
import { Room, RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication } from "livekit-client";
import { Maximize, Minimize } from "lucide-react";
import { onStateUpdate, sendCommand } from "@/lib/broadcast.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { encryptedRoom } from "@/stores/voice/e2ee.js";
import { fromBase64 } from "@/lib/e2ee/base64.js";
import { reportDecoders } from "@/stores/voice/decode-caps.js";
import { playScreenShareAtOnce } from "@/stores/voice/playout.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { Badge, Button, IconButton, Spinner } from "@/components/ui/index.js";
import { formatVideoStats, useVideoStats, videoStatsDetail } from "@/components/voice/useVideoStats.js";

const CLOSE_AFTER_END_MS = 2000;

/** Where the viewer is: waiting for the main window, joining, showing the stream, or done. */
type ViewerPhase = "waiting" | "connecting" | "live" | "ended" | "disconnected" | "failed";

const PHASE_TEXT: Record<Exclude<ViewerPhase, "live">, string> = {
  waiting: "Waiting for a screen share",
  connecting: "Connecting",
  ended: "Screen share ended",
  disconnected: "Disconnected from the stream",
  failed: "Couldn't connect to the stream",
};

/** Where the viewer can try again. */
const RETRYABLE: ReadonlySet<ViewerPhase> = new Set(["failed", "disconnected"]);

const currentWindow = () => import("@tauri-apps/api/window").then((m) => m.getCurrentWindow());

function closeWindow() {
  currentWindow().then((w) => w.close()).catch(() => {});
}

/**
 * The window's title: whose screen it shows, in the system's title bar and the taskbar. The main
 * window titles it on opening; this keeps it current as the pinned stream changes.
 */
function useWindowTitle(sharerName: string | null) {
  useEffect(() => {
    if (!sharerName) return;
    currentWindow().then((w) => w.setTitle(`${sharerName}'s screen`)).catch(() => {});
  }, [sharerName]);
}

/** Fills the window with the stream; Escape or the button leaves. */
function useFullscreen() {
  const [fullscreen, setFullscreen] = useState(false);
  const set = useCallback((on: boolean) => {
    currentWindow()
      .then((w) => w.setFullscreen(on))
      .then(() => setFullscreen(on))
      .catch((e) => dbg("voice", "Fullscreen failed", e));
  }, []);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") set(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen, set]);

  return [fullscreen, set] as const;
}

/**
 * Pop-out window for the main window's pinned screen share. The window is titled after the sharer
 * ("maya's screen"); under the system's title bar, while live, a bar with the live state, the
 * measured video and full screen; Retry when the connection fails or drops. It joins the room on
 * its own connection as a viewer, since joining as the user would kick the main window out. A
 * native stream is published by `<userId>-stream`; the main window says which identity to watch
 * and passes every sender's `screen` key, under both identities.
 */
export function PopoutScreenShareView() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [phase, setPhase] = useState<ViewerPhase>("waiting");
  const [sharerName, setSharerName] = useState<string | null>(null);
  const [publication, setPublication] = useState<RemoteTrackPublication | null>(null);
  const [fullscreen, setFullscreen] = useFullscreen();
  const retry = useRef<(() => void) | null>(null);
  const live = phase === "live";
  const stats = useVideoStats(videoRef, live, publication?.track ?? null);
  useWindowTitle(sharerName);

  useEffect(() => {
    let room: Room | null = null;
    // Screen share is end-to-end encrypted; the main window passes the senders' keys along.
    const keys = new FluxKeyProvider();
    const workers: Worker[] = [];
    let watching: { channelId: string; identity: string } | null = null;
    let connecting = false;
    let hasWatched = false;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;

    const show = (track: RemoteTrack, shown: RemoteTrackPublication) => {
      if (!videoRef.current) return;
      track.attach(videoRef.current);
      playScreenShareAtOnce(track);
      setPublication(shown);
      setPhase("live");
    };

    const disconnect = () => {
      room?.disconnect();
      room = null;
      setPublication(null);
    };

    async function watch(channelId: string, identity: string) {
      connecting = true;
      watching = { channelId, identity };
      disconnect();
      setPhase("connecting");
      try {
        const { token, url, screenToken, screenUrl } = await api.getVoiceToken(channelId, { viewer: true });
        const next = new Room({ adaptiveStream: false, e2ee: encryptedRoom(keys, workers) });
        room = next;
        next
          .on(RoomEvent.TrackSubscribed, (track, shown, participant) => {
            if (participant.identity === identity && track.source === Track.Source.ScreenShare) show(track, shown);
          })
          .on(RoomEvent.TrackUnsubscribed, (track) => {
            if (track.source !== Track.Source.ScreenShare || !videoRef.current) return;
            track.detach(videoRef.current);
            setPublication(null);
            setPhase("ended");
          })
          // Only this connection dropping: moving to another stream disconnects the last on purpose.
          .on(RoomEvent.Disconnected, () => {
            if (room === next) setPhase("disconnected");
          });
        await next.setE2EEEnabled(true);
        // Hybrid deployments carry screen share on the self-hosted room.
        await next.connect(screenUrl ?? url, screenToken ?? token);
        // This window watches too: streamers pick a codec it decodes.
        void reportDecoders(next);
        hasWatched = true;
        const existing = next.remoteParticipants.get(identity)?.getTrackPublication(Track.Source.ScreenShare);
        if (existing?.track) show(existing.track, existing);
      } catch (err) {
        setPhase("failed");
        dbg("voice", "Popout screen share connection failed", err);
      } finally {
        connecting = false;
      }
    }

    // The same stream again, after a failure or a dropped connection.
    retry.current = () => {
      if (watching && !connecting) void watch(watching.channelId, watching.identity);
    };

    const stopListening = onStateUpdate((message) => {
      if (message.type === "screen-keys") {
        for (const { identity, index, key } of message.keys) void keys.setKey(identity, index, fromBase64(key));
        return;
      }
      if (message.type !== "voice-state") return;
      const {
        connectedChannelId: channelId, screenSharerParticipantId: member, screenSharerIdentity: identity, screenSharerUsername,
      } = message;

      if (!channelId || !member || !identity) {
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
      if (connecting || (watching?.channelId === channelId && watching.identity === identity)) return;
      void watch(channelId, identity);
    });
    sendCommand({ type: "request-state" });

    return () => {
      retry.current = null;
      stopListening();
      if (closeTimer) clearTimeout(closeTimer);
      disconnect();
      for (const worker of workers) worker.terminate();
    };
  }, []);

  return (
    <div className="popout-viewer" data-fullscreen={fullscreen || undefined}>
      {/* Only while there is something in it: the live state, its figures and full screen. */}
      {(live || fullscreen) && (
        <header className="popout-viewer-bar">
          <div className="popout-viewer-title">
            {live && <Badge tone="accent" variant="solid">Live</Badge>}
            {/* The system's title bar names the screen; full screen hides it, so the bar says it then. */}
            {fullscreen && <span className="popout-viewer-name">{sharerName ? `${sharerName}'s screen` : "Screen share"}</span>}
          </div>
          <div className="popout-viewer-end">
            {live && stats && <span className="popout-viewer-stats" title={videoStatsDetail(stats)}>{formatVideoStats(stats)}</span>}
            <IconButton
              label={fullscreen ? "Exit full screen" : "Full screen"}
              icon={fullscreen ? <Minimize /> : <Maximize />}
              shortcut={fullscreen ? "Esc" : undefined}
              tooltipSide="bottom"
              onClick={() => setFullscreen(!fullscreen)}
            />
          </div>
        </header>
      )}
      <div className="popout-viewer-stage" onDoubleClick={() => live && setFullscreen(!fullscreen)}>
        <video ref={videoRef} autoPlay playsInline className="popout-viewer-video" data-hidden={!live || undefined} />
        {!live && (
          <div className="popout-viewer-status" role="status">
            {(phase === "waiting" || phase === "connecting") && <Spinner size={16} />}
            <span>{PHASE_TEXT[phase]}</span>
            {RETRYABLE.has(phase) && <Button size="sm" variant="secondary" onClick={() => retry.current?.()}>Retry</Button>}
          </div>
        )}
      </div>
    </div>
  );
}
