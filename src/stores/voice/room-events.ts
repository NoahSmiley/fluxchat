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

function bindRemoteAudio(room: Room, { store, remoteAudio }: RoomBindings) {
  room
    .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (track.kind !== Track.Kind.Audio) return;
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
