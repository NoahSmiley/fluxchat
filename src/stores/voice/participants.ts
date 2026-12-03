import { Track, type Participant } from "livekit-client";
import type { ScreenShareInfo, VoiceStore, VoiceUser } from "./types.js";

/** LiveKit name, falling back to a short identity. */
export const displayName = (participant: Pick<Participant, "name" | "identity">) =>
  participant.name ?? participant.identity.slice(0, 8);

function isDeafened(metadata: string | undefined): boolean {
  if (!metadata) return false;
  try {
    return !!(JSON.parse(metadata) as { deafened?: boolean }).deafened;
  } catch {
    return false;
  }
}

function hasScreenShare(participant: Participant): boolean {
  for (const publication of participant.videoTrackPublications.values()) {
    // Calls are end-to-end encrypted: a stream the server says is unencrypted isn't shown.
    if (publication.source === Track.Source.ScreenShare && (participant.isLocal || publication.isEncrypted)) return true;
  }
  return false;
}

/** Rebuilds `participants` from the LiveKit room. Remote deafen state travels in metadata. */
export function syncParticipants(store: VoiceStore) {
  const { room, isMuted, isDeafened: localDeafened } = store.getState();
  if (!room) return;
  const local = room.localParticipant;
  const users: VoiceUser[] = [
    { userId: local.identity, username: displayName(local), isMuted, isDeafened: localDeafened },
  ];
  for (const participant of room.remoteParticipants.values()) {
    // Subscribe-only identities are pop-out windows watching a stream, not people in the channel.
    if (participant.permissions?.canPublish === false) continue;
    users.push({
      userId: participant.identity,
      username: displayName(participant),
      isMuted: !participant.isMicrophoneEnabled,
      isDeafened: isDeafened(participant.metadata),
    });
  }
  store.setState({ participants: users });
}

/**
 * Rebuilds `screenSharers` from whichever room carries screen share, keeping the pin on a sharer
 * that is still live, otherwise pinning the first one.
 */
export function syncScreenSharers(store: VoiceStore) {
  const { room, screenRoom, pinnedScreenShare } = store.getState();
  const source = screenRoom ?? room;
  if (!source) return;
  const sharers: ScreenShareInfo[] = [source.localParticipant, ...source.remoteParticipants.values()]
    .filter(hasScreenShare)
    .map((p) => ({ participantId: p.identity, username: displayName(p) }));
  const pinStillLive = sharers.some((s) => s.participantId === pinnedScreenShare);
  store.setState({
    screenSharers: sharers,
    pinnedScreenShare: pinStillLive ? pinnedScreenShare : (sharers[0]?.participantId ?? null),
    ...(sharers.length === 0 && { theatreMode: false }),
  });
}
