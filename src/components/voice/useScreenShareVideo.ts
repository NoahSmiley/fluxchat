import { useEffect, useState, type RefObject } from "react";
import { RoomEvent, Track, type RemoteTrackPublication, type Room } from "livekit-client";
import { noteFullView } from "@/stores/voice/watching.js";

/** How a stream is shown: in full (the pinned tile, the pop-out) or small (thumbnails, picture in picture). */
export type StreamView = "full" | "preview";

/**
 * Keeps `videoRef` showing the screen share `identity` publishes (a member, or a member's
 * `<userId>-stream`), picking up tracks that arrive later. Returns the publication shown, for its
 * stats.
 */
export function useScreenShareVideo(
  videoRef: RefObject<HTMLVideoElement | null>,
  room: Room | null,
  identity: string,
  view: StreamView,
): RemoteTrackPublication | null {
  const [publication, setPublication] = useState<RemoteTrackPublication | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!room || !video) return;
    let shown: Track | undefined;

    const show = () => {
      const next = room.remoteParticipants.get(identity)?.getTrackPublication(Track.Source.ScreenShare);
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

  return publication;
}
