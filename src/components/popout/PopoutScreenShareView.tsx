import { useCallback, useEffect, useRef, useState } from "react";
import {
  Room, RoomEvent, Track, type Participant, type RemoteTrack, type RemoteTrackPublication, type TrackPublication,
} from "livekit-client";
import { Maximize, Minimize } from "lucide-react";
import { onStateUpdate, sendCommand } from "@/lib/broadcast.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { registerVerifiedFrames } from "@/lib/e2ee/verified-frames.js";
import { encryptedRoom, screenRoomFrames } from "@/stores/voice/e2ee.js";
import { screenKeyIdentities, viewerIdentity } from "@/stores/voice/stream-identity.js";
import { guardIdentity } from "@/stores/voice/room-identity.js";
import { followVerifiedScreenShare } from "@/stores/voice/verified-screen-share.js";
import { fromBase64 } from "@/lib/e2ee/base64.js";
import { reportDecoders } from "@/stores/voice/decode-caps.js";
import { playScreenShareAtOnce } from "@/stores/voice/playout.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { Badge, Button, IconButton, Spinner } from "@/components/ui/index.js";
import { formatVideoStats, useVideoStats, videoStatsDetail } from "@/components/voice/useVideoStats.js";
import { useStreamReadout } from "@/components/voice/useStreamReadout.js";
import { StreamVolume } from "@/components/voice/StreamVolume.js";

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

/**
 * Subscribes `room` to the video `identity` publishes and to nothing else, now and as tracks are
 * published (the room joins with `autoSubscribe` off).
 */
function receiveOnly(room: Room, identity: string) {
  const apply = (publication: TrackPublication, participant: Participant) => {
    const wanted = participant.identity === identity && publication.source === Track.Source.ScreenShare;
    const remote = publication as RemoteTrackPublication;
    if (remote.isDesired !== wanted) remote.setSubscribed(wanted);
  };
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) apply(publication, participant);
  }
  room.on(RoomEvent.TrackPublished, apply);
}

const currentWindow = () => import("@tauri-apps/api/window").then((m) => m.getCurrentWindow());

function closeWindow() {
  currentWindow().then((w) => w.close()).catch(() => {});
}

/**
 * The window's title: whose screen it shows, in the system's title bar and the taskbar. The main
 * window titles it on opening; this keeps it current as the watched stream changes.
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
 * Pop-out window for the stream the main window watches, moved here: the main window shows its
 * video nowhere else meanwhile (it keeps playing its audio), and closing this window with its
 * close button stops watching (docs/DESIGN.md, "Watching"). The window is titled after the sharer
 * ("maya's screen"); under the system's title bar, while live, a bar with the live state, the
 * measured video and full screen; Retry when the connection fails or drops. It joins the room on
 * its own connection as a viewer, since joining as the user would kick the main window out. A
 * native stream is published by `<userId>-stream`; the main window says which identity to watch
 * and passes every sender's `screen` key, under both identities, and the call's group. As in the
 * main window, a stream shows only once its frames decrypt under a current key from a member of
 * the group, whatever the server says (stores/voice/verified-screen-share.ts).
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
  // The connection it watches on, and whose stream: for the streamer's target and our report.
  const [viewerRoom, setViewerRoom] = useState<Room | null>(null);
  const [sharerId, setSharerId] = useState<string | null>(null);
  const target = useStreamReadout(live ? viewerRoom : null, sharerId, stats);
  // The stream's volume, played in the main window, which says what it is.
  const [streamVolume, setStreamVolume] = useState<{ volume: number; muted: boolean } | null>(null);
  const changeVolume = (change: { volume?: number; muted?: boolean }) => {
    if (!sharerId) return;
    setStreamVolume((v) => ({ volume: 1, muted: false, ...v, ...change }));
    sendCommand({ type: "stream-volume", userId: sharerId, ...change });
  };
  useWindowTitle(sharerName);

  useEffect(() => {
    let room: Room | null = null;
    // Screen share is end-to-end encrypted; the main window passes the senders' keys along, and
    // the group they must be from.
    const keys = new FluxKeyProvider();
    const frames = screenRoomFrames();
    const workers: Worker[] = [];
    let watching: { channelId: string; identity: string; selfId: string } | null = null;
    let connecting = false;
    let hasWatched = false;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    let stopFollowing: (() => void) | null = null;
    let shownTrack: RemoteTrack | null = null;

    const show = (shown: RemoteTrackPublication | null) => {
      const video = videoRef.current;
      const track = shown?.track ?? null;
      if (!video || track === shownTrack) return;
      shownTrack?.detach(video);
      shownTrack = track;
      setPublication(shown);
      if (!track) {
        // No longer from a member under a current key (they left, the group is being joined
        // again): nothing is shown until it is.
        setPhase((phase) => (phase === "live" ? "waiting" : phase));
        return;
      }
      track.attach(video);
      playScreenShareAtOnce(track);
      setPhase("live");
    };

    const disconnect = () => {
      stopFollowing?.();
      stopFollowing = null;
      if (shownTrack && videoRef.current) shownTrack.detach(videoRef.current);
      shownTrack = null;
      room?.disconnect();
      room = null;
      setViewerRoom(null);
      setPublication(null);
    };

    async function watch(channelId: string, identity: string, selfId: string) {
      connecting = true;
      watching = { channelId, identity, selfId };
      disconnect();
      setPhase("connecting");
      try {
        const { token, url, screenToken, screenUrl } = await api.getVoiceToken(channelId, { viewer: true });
        const next = new Room({ adaptiveStream: false, e2ee: encryptedRoom(keys, workers, frames) });
        registerVerifiedFrames(next, frames);
        room = next;
        next
          .on(RoomEvent.TrackUnsubscribed, (track) => {
            frames.forgetTrack(track.mediaStreamID);
            if (track.source !== Track.Source.ScreenShare || !videoRef.current) return;
            track.detach(videoRef.current);
            if (track === shownTrack) shownTrack = null;
            setPublication(null);
            setPhase("ended");
          })
          // Only this connection dropping: moving to another stream disconnects the last on purpose.
          .on(RoomEvent.Disconnected, () => {
            if (room === next) setPhase("disconnected");
          });
        await next.setE2EEEnabled(true);
        // Hybrid deployments carry screen share on the self-hosted room. Only the video of the
        // stream it shows comes: the main window keeps its audio, and nothing else is sent here.
        await next.connect(screenUrl ?? url, screenToken ?? token, { autoSubscribe: false });
        // Only ever as our own viewer: another identity is disconnected (docs/E2EE.md).
        let mismatched = false;
        guardIdentity(next, viewerIdentity(selfId), () => (mismatched = true));
        if (mismatched) return;
        receiveOnly(next, identity);
        // This window watches too: streamers pick a codec it decodes.
        void reportDecoders(next);
        hasWatched = true;
        if (room === next) {
          setViewerRoom(next);
          stopFollowing = followVerifiedScreenShare(next, identity, frames, show);
        }
      } catch (err) {
        setPhase("failed");
        dbg("voice", "Popout screen share connection failed", err);
      } finally {
        connecting = false;
      }
    }

    // The same stream again, after a failure or a dropped connection.
    retry.current = () => {
      if (watching && !connecting) void watch(watching.channelId, watching.identity, watching.selfId);
    };

    const stopListening = onStateUpdate((message) => {
      if (message.type === "screen-keys") {
        // No live epochs said: none (a main window that doesn't say shows nothing here either).
        const group = message.group ? { ...message.group, liveEpochs: message.group.liveEpochs ?? [] } : null;
        // Who left goes first (their keys destroyed, and every slot that isn't live), then the
        // live keys, so the pop-out holds exactly what the main window does.
        frames.setGroup(group);
        if (group) void keys.retain(group.liveEpochs, group.members.flatMap((m) => screenKeyIdentities(m)));
        for (const { identity, index, key } of message.keys) void keys.setKey(identity, index, fromBase64(key));
        return;
      }
      if (message.type !== "voice-state") return;
      const {
        connectedChannelId: channelId, selfId, screenSharerParticipantId: member, screenSharerIdentity: identity, screenSharerUsername,
        screenSharerStreamVolume,
      } = message;
      setSharerId(member);
      setStreamVolume(screenSharerStreamVolume ?? null);

      if (!channelId || !member || !identity || !selfId) {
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
      void watch(channelId, identity, selfId);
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
            {live && stats && <span className="popout-viewer-stats" title={videoStatsDetail(stats, target)}>{formatVideoStats(stats, target)}</span>}
            {live && streamVolume && (
              <StreamVolume
                name={sharerName ?? "this stream"}
                volume={streamVolume.volume}
                muted={streamVolume.muted}
                onVolume={(volume) => changeVolume({ volume })}
                onMuted={(muted) => changeVolume({ muted })}
              />
            )}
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
