import { RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication, type Room } from "livekit-client";
import type { VerifiedFrames } from "@/lib/e2ee/verified-frames.js";

/**
 * Follows the screen share `identity` publishes in `room` (a member, or a member's
 * `<userId>-stream`) and hands `show` its publication while its track may be shown, and null
 * while it may not: only once the room's worker has decrypted its frames under a current group
 * key and `identity` speaks for a member of the group (`frames`, src/lib/e2ee/verified-frames.ts).
 * The server's word that the track is encrypted counts for nothing; with no `frames`, nothing is
 * ever shown. Returns the function that stops following.
 */
export function followVerifiedScreenShare(
  room: Room,
  identity: string,
  frames: VerifiedFrames | null,
  show: (publication: RemoteTrackPublication | null) => void,
): () => void {
  let shown: { publication: RemoteTrackPublication; track: RemoteTrack } | null = null;
  const update = () => {
    const publication = room.remoteParticipants.get(identity)?.getTrackPublication(Track.Source.ScreenShare);
    const track = publication?.track;
    const verified = !!publication && !!track && !!frames?.isVerified(identity, track.mediaStreamID);
    if (verified ? shown?.publication === publication && shown.track === track : !shown) return;
    shown = verified ? { publication: publication!, track: track! } : null;
    show(shown?.publication ?? null);
  };
  update();
  room
    .on(RoomEvent.TrackSubscribed, update)
    .on(RoomEvent.TrackUnsubscribed, update)
    .on(RoomEvent.ParticipantDisconnected, update);
  const stopFrames = frames?.subscribe(update);
  return () => {
    room
      .off(RoomEvent.TrackSubscribed, update)
      .off(RoomEvent.TrackUnsubscribed, update)
      .off(RoomEvent.ParticipantDisconnected, update);
    stopFrames?.();
  };
}
