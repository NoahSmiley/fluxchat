import { Track, type Participant } from "livekit-client";
import { isStreamIdentity, memberOf } from "./stream-identity.js";
import type { ScreenShareInfo, VoiceStore, VoiceUser } from "./types.js";

/**
 * New names of people who renamed themselves this session. A LiveKit name is fixed when its
 * token is issued, so someone who renames mid-call keeps the old one there until they rejoin.
 */
const renamed = new Map<string, string>();

export function noteRename(userId: string, username: string) {
  renamed.set(userId, username);
}

/** The member's current name (a rename, else their LiveKit name), falling back to a short identity. */
export const displayName = (participant: Pick<Participant, "name" | "identity">) =>
  renamed.get(memberOf(participant.identity)) ?? participant.name ?? participant.identity.slice(0, 8);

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
 * that is still live, otherwise pinning the first one. A native stream (`<userId>-stream`) is
 * listed as its member; a member who somehow shares both ways is listed once, by the native one.
 */
export function syncScreenSharers(store: VoiceStore) {
  const { room, screenRoom, pinnedScreenShare } = store.getState();
  const source = screenRoom ?? room;
  if (!source) return;
  const byMember = new Map<string, ScreenShareInfo>();
  for (const p of [source.localParticipant, ...source.remoteParticipants.values()]) {
    if (!hasScreenShare(p)) continue;
    const member = memberOf(p.identity);
    if (byMember.has(member) && !isStreamIdentity(p.identity)) continue;
    byMember.set(member, { participantId: member, identity: p.identity, username: displayName(p) });
  }
  const sharers = [...byMember.values()];
  const pinStillLive = sharers.some((s) => s.participantId === pinnedScreenShare);
  store.setState({
    screenSharers: sharers,
    pinnedScreenShare: pinStillLive ? pinnedScreenShare : (sharers[0]?.participantId ?? null),
    ...(sharers.length === 0 && { theatreMode: false }),
  });
}
