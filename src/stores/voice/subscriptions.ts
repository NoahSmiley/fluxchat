/**
 * What the webview receives in the screen room (docs/STREAMING.md, "Watching"). It joins with
 * `autoSubscribe` off, so a stream starting costs it nothing: the server says who publishes, and
 * nothing of the stream comes. Watching a stream subscribes to its video and its audio, and to
 * nothing else; stopping (or switching to another stream) unsubscribes. While the watched stream is
 * popped out, its pop-out takes the video on its own connection and this window keeps only the
 * audio, so a member never takes two copies of a stream's video. Our own stream is never received:
 * we see a picture of it from the capture target instead (OwnStreamPreview).
 */
import { RoomEvent, Track, type Participant, type RemoteTrackPublication, type Room, type TrackPublication } from "livekit-client";
import { memberOf } from "./stream-identity.js";
import type { VoiceState, VoiceStore } from "./types.js";

type Wanted = Pick<VoiceState, "watchedScreenShare" | "screenSharers" | "streamPoppedOut">;

/**
 * Whether this window wants `publication` of `identity`: the watched stream's video (unless it is
 * popped out) and audio, nothing else, and never anything of our own (`self`, our webview's
 * identity).
 */
function wantsTrack(state: Wanted, self: string, identity: string, source: Track.Source): boolean {
  if (!state.watchedScreenShare || memberOf(identity) === memberOf(self)) return false;
  const watched = state.screenSharers.find((s) => s.participantId === state.watchedScreenShare);
  if (watched?.identity !== identity) return false;
  if (source === Track.Source.ScreenShareAudio) return true;
  return source === Track.Source.ScreenShare && !state.streamPoppedOut;
}

/** Subscribes to `publication` if this window wants it and unsubscribes if it doesn't. */
export function applySubscription(store: VoiceStore, room: Room, publication: TrackPublication, participant: Participant): boolean {
  const remote = publication as RemoteTrackPublication;
  const wanted = wantsTrack(store.getState(), room.localParticipant.identity, participant.identity, publication.source);
  if (remote.isDesired !== wanted) remote.setSubscribed(wanted);
  return wanted;
}

/**
 * Keeps the screen room's subscriptions to what is watched, as it changes and as streams are
 * published (a stream's audio after its video, a stream that restarts, a reconnect). Returns the
 * function that stops following.
 */
export function bindSubscriptions(room: Room, store: VoiceStore): () => void {
  const apply = () => {
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) applySubscription(store, room, publication, participant);
    }
  };
  const published = (publication: TrackPublication, participant: Participant) => applySubscription(store, room, publication, participant);
  room
    .on(RoomEvent.TrackPublished, published)
    .on(RoomEvent.Connected, apply)
    .on(RoomEvent.Reconnected, apply);
  const stop = store.subscribe((state, prev) => {
    if (
      state.watchedScreenShare !== prev.watchedScreenShare
      || state.streamPoppedOut !== prev.streamPoppedOut
      || state.screenSharers !== prev.screenSharers
    ) apply();
  });
  apply();
  return () => {
    stop();
    room
      .off(RoomEvent.TrackPublished, published)
      .off(RoomEvent.Connected, apply)
      .off(RoomEvent.Reconnected, apply);
  };
}
