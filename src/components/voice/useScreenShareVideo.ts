import { useEffect, type RefObject } from "react";
import { RoomEvent, Track, VideoQuality, type RemoteTrackPublication, type Room } from "livekit-client";

export type StreamView = "full" | "preview";

const VIEWS: Record<StreamView, { width: number; height: number; quality: VideoQuality }> = {
  full: { width: 1920, height: 1080, quality: VideoQuality.HIGH },
  preview: { width: 640, height: 360, quality: VideoQuality.MEDIUM },
};

/** Asks the SFU for the layer that fits how the stream is shown. */
export function requestStreamQuality(publication: RemoteTrackPublication, view: StreamView) {
  const { width, height, quality } = VIEWS[view];
  publication.setVideoDimensions({ width, height });
  publication.setVideoQuality(quality);
}

/** Keeps `videoRef` showing a participant's screen share, picking up tracks that arrive later. */
export function useScreenShareVideo(
  videoRef: RefObject<HTMLVideoElement | null>,
  room: Room | null,
  participantId: string,
  view: StreamView,
) {
  useEffect(() => {
    const video = videoRef.current;
    if (!room || !video) return;
    const isLocal = participantId === room.localParticipant.identity;
    let shown: Track | undefined;

    const show = () => {
      const participant = isLocal ? room.localParticipant : room.remoteParticipants.get(participantId);
      const publication = participant?.getTrackPublication(Track.Source.ScreenShare);
      const track = publication?.track;
      if (!publication || !track || track === shown) return;
      shown?.detach(video);
      track.attach(video);
      shown = track;
      if (!isLocal) requestAnimationFrame(() => requestStreamQuality(publication as RemoteTrackPublication, view));
    };

    const onTrackSubscribed = (track: Track, _publication: unknown, participant: { identity: string }) => {
      if (participant.identity === participantId && track.kind === Track.Kind.Video) show();
    };

    show();
    room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
    return () => {
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
      shown?.detach(video);
    };
  }, [videoRef, room, participantId, view]);
}
