import { RoomEvent, Track, type Room } from "livekit-client";
import { playStreamStartSound } from "@/lib/sounds.js";
import { updateLobbyMusic } from "./lobby.js";
import { syncParticipants, syncScreenSharers } from "./participants.js";
import type { RemoteAudio } from "./remote-audio.js";
import type { VoiceStore } from "./types.js";

interface RoomBindings {
  store: VoiceStore;
  remoteAudio: RemoteAudio;
  onDisconnected: () => void;
}

interface VoiceRoomBindings extends RoomBindings {
  /** False in hybrid deployments, where screen share lives on a separate room. */
  carriesScreenShare: boolean;
  onMicPublished: () => void;
}

/** Participants, mute and deafen state, remote audio, and screen share unless that is hybrid. */
export function bindVoiceRoom(room: Room, bindings: VoiceRoomBindings) {
  const { store } = bindings;
  const participantsChanged = () => syncParticipants(store);
  room
    .on(RoomEvent.ParticipantConnected, () => {
      syncParticipants(store);
      updateLobbyMusic(store);
    })
    .on(RoomEvent.ParticipantDisconnected, () => {
      syncParticipants(store);
      syncScreenSharers(store);
      updateLobbyMusic(store);
    })
    .on(RoomEvent.ParticipantMetadataChanged, participantsChanged)
    .on(RoomEvent.TrackMuted, participantsChanged)
    .on(RoomEvent.TrackUnmuted, participantsChanged)
    .on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) participantsChanged();
    })
    .on(RoomEvent.TrackUnsubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) participantsChanged();
    })
    .on(RoomEvent.LocalTrackPublished, (publication) => {
      if (publication.source === Track.Source.Microphone) bindings.onMicPublished();
    })
    .on(RoomEvent.Disconnected, bindings.onDisconnected);
  bindRemoteAudio(room, bindings);
  if (bindings.carriesScreenShare) bindScreenShare(room, store);
}

/** The hybrid screen room: screen share video and its audio. */
export function bindScreenRoom(room: Room, bindings: RoomBindings) {
  room.on(RoomEvent.Disconnected, bindings.onDisconnected);
  bindRemoteAudio(room, bindings);
  bindScreenShare(room, bindings.store);
}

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

function bindRemoteAudio(room: Room, { store, remoteAudio }: RoomBindings) {
  room
    .on(RoomEvent.EncryptionError, (_error, participant) => {
      if (participant && !participant.isLocal) setUnreadable(store, participant.identity, true);
    })
    .on(RoomEvent.ParticipantEncryptionStatusChanged, (encrypted, participant) => {
      if (participant && !participant.isLocal && encrypted) setUnreadable(store, participant.identity, false);
    })
    .on(RoomEvent.ParticipantDisconnected, (participant) => setUnreadable(store, participant.identity, false))
    .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (track.kind !== Track.Kind.Audio) return;
      // livekit-client plays a track the server marks unencrypted as it comes; calls fail closed.
      if (!publication.isEncrypted) {
        setUnreadable(store, participant.identity, true, { expires: false });
        return;
      }
      const volume = store.getState().participantVolumes[participant.identity] ?? 1;
      remoteAudio.add(publication.trackSid, track, participant.identity, volume);
    })
    .on(RoomEvent.TrackUnsubscribed, (track, publication) => {
      if (track.kind === Track.Kind.Audio) remoteAudio.remove(publication.trackSid);
    });
}

function bindScreenShare(room: Room, store: VoiceStore) {
  const sharersChanged = () => syncScreenSharers(store);
  room
    .on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === Track.Kind.Video) sharersChanged();
    })
    .on(RoomEvent.TrackUnsubscribed, (track) => {
      if (track.kind !== Track.Kind.Video) return;
      track.detach();
      sharersChanged();
    })
    .on(RoomEvent.TrackPublished, (publication) => {
      if (publication.source === Track.Source.ScreenShare) playStreamStartSound();
      sharersChanged();
    })
    .on(RoomEvent.TrackUnpublished, sharersChanged)
    .on(RoomEvent.LocalTrackPublished, (publication) => {
      if (publication.source === Track.Source.ScreenShare) store.setState({ isScreenSharing: true });
      sharersChanged();
    })
    .on(RoomEvent.LocalTrackUnpublished, (publication) => {
      if (publication.source === Track.Source.ScreenShare) store.setState({ isScreenSharing: false });
      sharersChanged();
    });
}
