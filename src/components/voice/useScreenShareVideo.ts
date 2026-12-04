import { useEffect, useState, type RefObject } from "react";
import { RoomEvent, Track, type RemoteTrackPublication, type Room, type TrackPublication } from "livekit-client";
import { noteFullView } from "@/stores/voice/watching.js";
import { applyViewQuality, shownSize, type StreamView, type ViewQuality } from "./viewQuality.js";

export type { StreamView } from "./viewQuality.js";

/** How long a resize settles before the server is asked for another layer. */
const RESIZE_SETTLE_MS = 300;

/**
 * Asks the server for the layer of `publication` that fits `quality` and how it is shown,
 * following the element's size for Auto. Every request is a ceiling: below it the server picks
 * the layer by this viewer's bandwidth.
 */
export function useLayerRequest(
  videoRef: RefObject<HTMLVideoElement | null>,
  publication: RemoteTrackPublication | null,
  view: StreamView,
  quality: ViewQuality,
) {
  useEffect(() => {
    const video = videoRef.current;
    if (!publication || !video) return;
    const request = () => applyViewQuality(publication, quality, view, shownSize(video));
    const frame = requestAnimationFrame(request);
    if (view !== "full" || quality !== "auto" || typeof ResizeObserver === "undefined") {
      return () => cancelAnimationFrame(frame);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(request, RESIZE_SETTLE_MS);
    });
    observer.observe(video);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [videoRef, publication, view, quality]);
}

/**
 * Keeps `videoRef` showing the screen share `identity` publishes (a member, or a member's
 * `<userId>-stream`), picking up tracks that arrive later, and asks the server for the layer
 * that fits `view` and `quality`. Returns the publication shown, for its layers and stats.
 */
export function useScreenShareVideo(
  videoRef: RefObject<HTMLVideoElement | null>,
  room: Room | null,
  identity: string,
  view: StreamView,
  quality: ViewQuality = "auto",
): TrackPublication | null {
  const [publication, setPublication] = useState<TrackPublication | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!room || !video) return;
    const isLocal = identity === room.localParticipant.identity;
    let shown: Track | undefined;

    const show = () => {
      const participant = isLocal ? room.localParticipant : room.remoteParticipants.get(identity);
      const next = participant?.getTrackPublication(Track.Source.ScreenShare);
      const track = next?.track;
      if (!next || !track || track === shown) return;
      shown?.detach(video);
      track.attach(video);
      shown = track;
      setPublication(next);
    };

    const onTrackSubscribed = (track: Track, _publication: unknown, participant: { identity: string }) => {
      if (participant.identity === identity && track.kind === Track.Kind.Video) show();
    };

    show();
    room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
    return () => {
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
      shown?.detach(video);
      setPublication(null);
    };
  }, [videoRef, room, identity]);

  // Shown at full size: we watch this stream (stores/voice/watching.ts).
  useEffect(() => {
    if (view !== "full" || !room) return;
    const local = room.localParticipant.identity;
    noteFullView(identity, local, 1);
    return () => noteFullView(identity, local, -1);
  }, [view, room, identity]);

  const remote = publication && room && identity !== room.localParticipant.identity ? publication as RemoteTrackPublication : null;
  useLayerRequest(videoRef, remote, view, quality);
  return publication;
}
