import { useEffect, useRef, useState } from "react";
import { Room, RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication } from "livekit-client";
import { onStateUpdate, sendCommand } from "@/lib/broadcast.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { requestStreamQuality } from "@/components/voice/useScreenShareVideo.js";

const CLOSE_AFTER_END_MS = 2000;

function closeWindow() {
  import("@tauri-apps/api/window").then((m) => m.getCurrentWindow().close()).catch(() => {});
}

/**
 * Pop-out window for the main window's pinned screen share. It joins the room on its own
 * connection as a viewer, since joining as the user would kick the main window out.
 */
export function PopoutScreenShareView() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [status, setStatus] = useState("Waiting for screen share...");
  const [sharerName, setSharerName] = useState<string | null>(null);

  useEffect(() => {
    let room: Room | null = null;
    let watching: { channelId: string; sharerId: string } | null = null;
    let connecting = false;
    let hasWatched = false;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;

    const show = (track: RemoteTrack, publication: RemoteTrackPublication) => {
      if (!videoRef.current) return;
      track.attach(videoRef.current);
      requestAnimationFrame(() => requestStreamQuality(publication, "full"));
      setStatus("Watching");
    };

    const disconnect = () => {
      room?.disconnect();
      room = null;
    };

    async function watch(channelId: string, sharerId: string) {
      connecting = true;
      watching = { channelId, sharerId };
      disconnect();
      setStatus("Connecting...");
      try {
        const { token, url, screenToken, screenUrl } = await api.getVoiceToken(channelId, { viewer: true });
        const next = new Room({ adaptiveStream: false });
        room = next;
        next
          .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
            if (participant.identity === sharerId && track.source === Track.Source.ScreenShare) show(track, publication);
          })
          .on(RoomEvent.TrackUnsubscribed, (track) => {
            if (track.source !== Track.Source.ScreenShare || !videoRef.current) return;
            track.detach(videoRef.current);
            setStatus("Screen share ended");
          })
          .on(RoomEvent.Disconnected, () => setStatus("Disconnected"));
        // Hybrid deployments carry screen share on the self-hosted room.
        await next.connect(screenUrl ?? url, screenToken ?? token);
        hasWatched = true;
        const publication = next.remoteParticipants.get(sharerId)?.getTrackPublication(Track.Source.ScreenShare);
        if (publication?.track) show(publication.track, publication);
      } catch (err) {
        setStatus("Connection failed");
        dbg("voice", "Popout screen share connection failed", err);
      } finally {
        connecting = false;
      }
    }

    const stopListening = onStateUpdate((message) => {
      if (message.type !== "voice-state") return;
      const { connectedChannelId: channelId, screenSharerParticipantId: sharerId, screenSharerUsername } = message;

      if (!channelId || !sharerId) {
        disconnect();
        watching = null;
        // Close once a stream we showed has ended, not while the main window is still starting up.
        if (hasWatched && !closeTimer) {
          setStatus("Screen share ended");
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
    };
  }, []);

  return (
    <div className="popout-screenshare">
      <div className="popout-header">
        <span>{sharerName ? `${sharerName}'s screen` : "Screen Share"}</span>
        <span className="popout-status">{status}</span>
      </div>
      <video ref={videoRef} autoPlay playsInline className="popout-screenshare-video" />
    </div>
  );
}
