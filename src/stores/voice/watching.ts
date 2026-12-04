/**
 * Who watches which stream, for the cues as people start and stop watching (docs/STREAMING.md,
 * "Watching"). A stream is watched while it is shown at full size here: the pinned tile, the
 * floating player or a pop-out, not a thumbnail. Each client tells the screen room which members'
 * streams it watches in the attribute `flux.watching` ("<userId>,<userId>", empty for none).
 * We hear a cue as we open and close someone's stream, and a streamer hears one as people start
 * and stop watching theirs.
 */
import { ConnectionState, RoomEvent, type Participant, type Room } from "livekit-client";
import { dbg } from "@/lib/debug.js";
import { playViewerJoinSound, playViewerLeaveSound, playWatchStartSound, playWatchStopSound } from "@/lib/sounds.js";
import { memberOf } from "./stream-identity.js";
import type { VoiceStore } from "./types.js";

export const WATCHING_ATTRIBUTE = "flux.watching";

/**
 * How long the streams shown here settle before they count: a tile that moves (the Streams tab
 * to the floating player) unmounts and mounts again, which is no change.
 */
export const WATCH_SETTLE_MS = 400;

export function parseWatching(value: string | undefined): Set<string> {
  return new Set((value ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}

export function formatWatching(members: Iterable<string>): string {
  return [...members].sort().join(",");
}

/** Cues play only in a call, and not while deafened. */
export function cuesAllowed(store: VoiceStore): boolean {
  const { connectedChannelId, isDeafened } = store.getState();
  return !!connectedChannelId && !isDeafened;
}

let boundStore: VoiceStore | null = null;
/** Full-size views open here, by the member whose stream they show. */
const shown = new Map<string, number>();
/** What the screen room was last told. */
let published = new Set<string>();
let settleTimer: ReturnType<typeof setTimeout> | null = null;

/** The room our watching is told to: the screen room, or the call when it carries screen share. */
function watchingRoom(): Room | null {
  const state = boundStore?.getState();
  return state?.screenRoom ?? state?.room ?? null;
}

async function publish(members: Set<string>): Promise<void> {
  const room = watchingRoom();
  if (!room || room.state !== ConnectionState.Connected) return;
  try {
    await room.localParticipant.setAttributes({ [WATCHING_ATTRIBUTE]: formatWatching(members) });
  } catch (e) {
    dbg("voice", "Telling the room which streams we watch failed", e);
  }
}

function settle() {
  settleTimer = null;
  const now = new Set(shown.keys());
  const opened = [...now].some((m) => !published.has(m));
  const closed = [...published].some((m) => !now.has(m));
  if (!opened && !closed) return;
  published = now;
  if (boundStore && cuesAllowed(boundStore)) (opened ? playWatchStartSound : playWatchStopSound)();
  void publish(now);
}

/**
 * A stream (`identity`, a member or their native stream) is now shown at full size here (`1`),
 * or no longer (`-1`). Our own stream doesn't count.
 */
export function noteFullView(identity: string, localIdentity: string, delta: 1 | -1) {
  const member = memberOf(identity);
  if (member === memberOf(localIdentity)) return;
  const count = Math.max(0, (shown.get(member) ?? 0) + delta);
  if (count === 0) shown.delete(member);
  else shown.set(member, count);
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = setTimeout(settle, WATCH_SETTLE_MS);
}

/**
 * Follows who watches our stream in `room` (the one carrying screen share), with a cue as
 * people start and stop while we stream; and tells the room what we watch once it connects.
 */
export function bindWatching(room: Room, store: VoiceStore) {
  boundStore = store;
  /** What each participant watches, by identity (a pop-out is its own participant). */
  const watching = new Map<string, Set<string>>();
  const me = () => memberOf(room.localParticipant.identity);
  /** The members watching our stream. */
  const viewers = () => {
    const out = new Set<string>();
    for (const [identity, members] of watching) {
      if (members.has(me()) && memberOf(identity) !== me()) out.add(memberOf(identity));
    }
    return out;
  };
  const streaming = () => store.getState().screenSharers.some((s) => s.participantId === me());

  const update = (participant: Participant, members: Set<string>, cue: boolean) => {
    const before = viewers();
    if (members.size > 0) watching.set(participant.identity, members);
    else watching.delete(participant.identity);
    const after = viewers();
    if (!cue || !streaming() || !cuesAllowed(store)) return;
    if ([...after].some((m) => !before.has(m))) playViewerJoinSound();
    else if ([...before].some((m) => !after.has(m))) playViewerLeaveSound();
  };
  const read = (participant: Participant) => parseWatching(participant.attributes[WATCHING_ATTRIBUTE]);

  room
    .on(RoomEvent.Connected, () => {
      // Whoever was already watching when we joined: no cue for them.
      for (const participant of room.remoteParticipants.values()) update(participant, read(participant), false);
      if (published.size > 0) void publish(published);
    })
    .on(RoomEvent.ParticipantConnected, (participant) => update(participant, read(participant), true))
    .on(RoomEvent.ParticipantDisconnected, (participant) => update(participant, new Set(), true))
    .on(RoomEvent.ParticipantAttributesChanged, (changed, participant) => {
      if (participant.isLocal || !(WATCHING_ATTRIBUTE in changed)) return;
      update(participant, read(participant), true);
    });
}

/** Test seam: forget what this window shows and has told the room. */
export function resetWatching() {
  shown.clear();
  published = new Set();
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  boundStore = null;
}
