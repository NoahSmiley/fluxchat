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

/** The participant attribute a streamer's webview says what it shares in ("Zed", "Built-in Display"). */
export const SHARING_ATTRIBUTE = "flux.sharing";

/**
 * Rebuilds `screenSharers` from the screen room. A native stream (`<userId>-stream`) is listed as
 * its member; a member who somehow shares both ways is listed once, by the native one. Only
 * members of the call's group are listed (the room's verified frames): anyone else in the LiveKit
 * room, someone who left back with an old token, is not, and what they publish is never shown
 * either. Listing needs nothing of the stream itself: the server says who publishes, and the
 * sharer's webview what it shares. The watched stream stays watched while it is live; once it
 * ends, nothing is watched (and nothing takes its place: watching is chosen).
 */
export function syncScreenSharers(store: VoiceStore) {
  const { screenRoom, watchedScreenShare } = store.getState();
  if (!screenRoom) return;
  const frames = verifiedFramesOf(screenRoom);
  const byMember = new Map<string, ScreenShareInfo>();
  for (const p of screenRoom.remoteParticipants.values()) {
    if (!hasScreenShare(p) || !frames?.isMember(p.identity)) continue;
    const member = memberOf(p.identity);
    if (byMember.has(member) && !isStreamIdentity(p.identity)) continue;
    const sharing = screenRoom.remoteParticipants.get(member)?.attributes?.[SHARING_ATTRIBUTE];
    byMember.set(member, { participantId: member, identity: p.identity, username: displayName(p), ...(sharing && { sharing }) });
  }
  const sharers = [...byMember.values()];
  const watchedLive = sharers.some((s) => s.participantId === watchedScreenShare);
  const before = store.getState().screenSharers;
  store.setState({
    screenSharers: sameSharers(before, sharers) ? before : sharers,
    ...(!watchedLive && { watchedScreenShare: null, streamPoppedOut: false, theatreMode: false }),
  });
}

function sameSharers(a: ScreenShareInfo[], b: ScreenShareInfo[]): boolean {
  return a.length === b.length && a.every((s, i) =>
    s.participantId === b[i].participantId && s.identity === b[i].identity && s.username === b[i].username && s.sharing === b[i].sharing);
}
