import {
  ConnectionState, RoomEvent, Track,
  type Participant, type RemoteTrack, type RemoteTrackPublication, type Room, type TrackPublication,
} from "livekit-client";
import type { VerifiedFrames } from "@/lib/e2ee/verified-frames.js";
import { playStreamEndSound, playStreamStartSound } from "@/lib/sounds.js";
import { syncScreenSharers } from "./participants.js";
import { playScreenShareAtOnce } from "./playout.js";
import type { RemoteAudio } from "./remote-audio.js";
import { streamIdentity } from "./stream-identity.js";
import type { VoiceStore } from "./types.js";
import { bindWatching, cuesAllowed } from "./watching.js";

/**
 * A participant counts as unreadable this long after their last decryption error. livekit-client
 * reports failures but not recoveries, and a key change always fails a few frames as it goes round.
 */
const UNREADABLE_FOR_MS = 3000;
const unreadableTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Marks whether this client can decrypt `identity`'s frames, for the call's encryption panel. */
function setUnreadable(store: VoiceStore, identity: string, unreadable: boolean, { expires = true } = {}) {
  clearTimeout(unreadableTimers.get(identity));
  unreadableTimers.delete(identity);
  if (unreadable && expires) unreadableTimers.set(identity, setTimeout(() => setUnreadable(store, identity, false), UNREADABLE_FOR_MS));
  const current = store.getState().e2eeUnreadable;
  if (current.has(identity) === unreadable) return;
  const next = new Set(current);
  if (unreadable) next.add(identity);
  else next.delete(identity);
  store.setState({ e2eeUnreadable: next });
}

/**
 * The webview never watches or plays our own native stream (`<userId>-stream`): it would take
 * the stream's whole bitrate to show us our own screen, and play our own app audio back to us.
 * The call shows a local preview instead. True when the publication is ours (now unsubscribed).
 */
function declineOwnStream(room: Room, publication: TrackPublication, participant: Participant): boolean {
  if (participant.identity !== streamIdentity(room.localParticipant.identity)) return false;
  const remote = publication as RemoteTrackPublication;
  if (remote.isDesired || remote.isSubscribed) remote.setSubscribed(false);
  return true;
}

/**
 * The screen room: who shares, their video and audio, and whose frames don't decrypt. Screen share
 * audio plays only while verified (`frames`: decrypted under a current group key, from a member),
 * whatever the server says about it; video is shown the same way (useScreenShareVideo).
 */
export function bindScreenRoom(room: Room, store: VoiceStore, remoteAudio: RemoteAudio, frames: VerifiedFrames, onDisconnected: () => void) {
  const sharersChanged = () => syncScreenSharers(store);
  /** A stream starting or ending, ours included; not while the room connects or leaves. */
  const cue = (play: () => void) => {
    if (room.state === ConnectionState.Connected && cuesAllowed(store)) play();
  };
  /** Screen share audio subscribed, by track SID, and whether it plays. */
  const audio = new Map<string, { track: RemoteTrack; publication: RemoteTrackPublication; identity: string; playing: boolean }>();
  const syncAudio = () => {
    for (const [trackSid, entry] of audio) {
      const verified = frames.isVerified(entry.identity, entry.track.mediaStreamID);
      if (verified === entry.playing) continue;
      entry.playing = verified;
      if (!verified) {
        remoteAudio.remove(trackSid);
        continue;
      }
      if (entry.publication.source === Track.Source.ScreenShareAudio) playScreenShareAtOnce(entry.track);
      const volume = store.getState().participantVolumes[entry.identity] ?? 1;
      remoteAudio.add(trackSid, entry.track, entry.identity, volume);
    }
  };
  // What may play, and who may be listed, follows the group and what the worker decrypts.
  const stopFrames = frames.subscribe(() => {
    syncAudio();
    sharersChanged();
  });
  room
    .on(RoomEvent.Disconnected, () => {
      stopFrames();
      onDisconnected();
    })
    .on(RoomEvent.EncryptionError, (_error, participant) => {
      if (participant && !participant.isLocal) setUnreadable(store, participant.identity, true);
    })
    .on(RoomEvent.ParticipantEncryptionStatusChanged, (encrypted, participant) => {
      if (participant && !participant.isLocal && encrypted) setUnreadable(store, participant.identity, false);
    })
    .on(RoomEvent.ParticipantDisconnected, (participant) => setUnreadable(store, participant.identity, false));
  bindWatching(room, store);
  room
    .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (declineOwnStream(room, publication, participant)) return;
      if (track.kind === Track.Kind.Video) {
        if (publication.source === Track.Source.ScreenShare) playScreenShareAtOnce(track);
        sharersChanged();
        return;
      }
      // A track the server marks unencrypted is said to be unreadable; whatever the mark, it plays
      // only once verified (syncAudio).
      if (!publication.isEncrypted) setUnreadable(store, participant.identity, true, { expires: false });
      audio.set(publication.trackSid, { track, publication, identity: participant.identity, playing: false });
      syncAudio();
    })
    .on(RoomEvent.TrackUnsubscribed, (track, publication) => {
      frames.forgetTrack(track.mediaStreamID);
      if (track.kind === Track.Kind.Audio) {
        audio.delete(publication.trackSid);
        remoteAudio.remove(publication.trackSid);
        return;
      }
      track.detach();
      sharersChanged();
    })
    .on(RoomEvent.TrackPublished, (publication, participant) => {
      // Our own native stream is listed (with its local preview) but never subscribed to. Its
      // start cue plays all the same: it tells us we are live.
      declineOwnStream(room, publication, participant);
      if (publication.source === Track.Source.ScreenShare) cue(playStreamStartSound);
      sharersChanged();
    })
    .on(RoomEvent.TrackUnpublished, (publication) => {
      if (publication.source === Track.Source.ScreenShare) cue(playStreamEndSound);
      sharersChanged();
    });
}
