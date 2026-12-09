import { Track, type Participant } from "livekit-client";
import { verifiedFramesOf } from "@/lib/e2ee/verified-frames.js";
import { isStreamIdentity, memberOf } from "./stream-identity.js";
import type { ScreenShareInfo, VoiceStore } from "./types.js";

/**
 * New names of people who renamed themselves this session. A LiveKit name is fixed when its
 * token is issued, so someone who renames mid-call keeps the old one there until they rejoin.
 */
const renamed = new Map<string, string>();

export function noteRename(userId: string, username: string) {
  renamed.set(userId, username);
}

/** The member's current name (a rename, else their LiveKit name), falling back to a short identity. */
const displayName = (participant: Pick<Participant, "name" | "identity">) =>
  renamed.get(memberOf(participant.identity)) ?? participant.name ?? participant.identity.slice(0, 8);

/** Calls are end-to-end encrypted: a stream the server says is unencrypted isn't listed. */
function hasScreenShare(participant: Participant): boolean {
  for (const publication of participant.videoTrackPublications.values()) {
    if (publication.source === Track.Source.ScreenShare && publication.isEncrypted) return true;
  }
  return false;
}

/**
 * Rebuilds `screenSharers` from the screen room, keeping the pin on a sharer that is still live,
 * otherwise pinning the first one. A native stream (`<userId>-stream`) is listed as its member;
 * a member who somehow shares both ways is listed once, by the native one. Only members of the
 * call's group are listed (the room's verified frames): anyone else in the LiveKit room, someone
 * who left back with an old token, is not, and what they publish is never shown either.
 */
export function syncScreenSharers(store: VoiceStore) {
  const { screenRoom, pinnedScreenShare } = store.getState();
  if (!screenRoom) return;
  const frames = verifiedFramesOf(screenRoom);
  const byMember = new Map<string, ScreenShareInfo>();
  for (const p of screenRoom.remoteParticipants.values()) {
    if (!hasScreenShare(p) || !frames?.isMember(p.identity)) continue;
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
