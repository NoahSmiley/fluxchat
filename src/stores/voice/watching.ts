/**
 * Who watches which stream (docs/DESIGN.md, "Watching"; docs/STREAMING.md, "Watching").
 *
 * Watching is a choice, held in the store (`watchedScreenShare`): it starts with Watch and ends
 * only with Stop watching, closing the floating player or the pop-out with its close button,
 * watching another stream, leaving the call or the stream ending. Where the stream shows (the
 * Streams tab, the floating player, theatre mode, a pop-out, Flux behind other windows) has no say,
 * so switching tabs, channels or windows never starts or ends it.
 *
 * Each client tells the screen room which member's stream it watches in the attribute
 * `flux.watching` ("<userId>", empty for none), and that it receives only what it lists there
 * (`flux.subscribes`: "watched"; clients without it receive every stream, as Flux 0.8.2 and earlier
 * do). From those, everyone knows who watches each stream (the Streams tab's counts), the
 * streamer hears someone start and stop watching theirs, and the streamer's app counts the copies
 * of its stream the server sends (native-stream.ts).
 */
import { ConnectionState, RoomEvent, type Participant, type Room } from "livekit-client";
import { dbg } from "@/lib/debug.js";
import { playViewerJoinSound, playViewerLeaveSound, playWatchStartSound, playWatchStopSound } from "@/lib/sounds.js";
import { isStreamIdentity, memberOf } from "./stream-identity.js";
import type { VoiceState, VoiceStore } from "./types.js";

export const WATCHING_ATTRIBUTE = "flux.watching";
/** Says that a client receives only the streams it lists in `flux.watching`. */
export const SUBSCRIBES_ATTRIBUTE = "flux.subscribes";
export const SUBSCRIBES_WATCHED = "watched";

/**
 * How long a viewer who dropped out of the room (a network blip, a reconnect, ours or theirs) has
 * to come back still watching before the streamer hears them stop: back in time, nothing plays.
 */
export const RECONNECT_GRACE_MS = 3000;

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

interface RoomMember {
  identity: string;
  attributes?: Readonly<Record<string, string>>;
}

/**
 * How many copies of `self`'s stream the server sends: one for each member watching it (a
 * member's webview and its pop-out never both take the video), and one for every client that
 * doesn't say it receives only what it watches. Native stream publishers receive nothing.
 */
export function streamCopies(remotes: Iterable<RoomMember>, self: string): number {
  const members = new Set<string>();
  let everything = 0;
  for (const p of remotes) {
    if (isStreamIdentity(p.identity)) continue;
    if (p.attributes?.[SUBSCRIBES_ATTRIBUTE] !== SUBSCRIBES_WATCHED) everything += 1;
    else if (memberOf(p.identity) !== self && parseWatching(p.attributes?.[WATCHING_ATTRIBUTE]).has(self)) members.add(memberOf(p.identity));
  }
  return members.size + everything;
}

/** The member whose stream we watch, for the room: never our own (that is a local picture). */
function watchedBy(state: Pick<VoiceState, "watchedScreenShare">, self: string): string | null {
  const watched = state.watchedScreenShare;
  return watched && watched !== self ? watched : null;
}

function sameViewers(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => b[k] && a[k].join(",") === b[k].join(","));
}

/**
 * Tells the room what we watch as it changes, with our own cue as we start and stop; follows who
 * watches every stream (`streamViewers`); and, while we stream, plays a cue as someone starts or
 * stops watching ours: once each, never for a viewer who drops out and is back within
 * RECONNECT_GRACE_MS. Returns the function that stops following.
 */
export function bindWatching(room: Room, store: VoiceStore): () => void {
  /** What each remote participant watches, by identity (a pop-out is its own participant). */
  const watching = new Map<string, Set<string>>();
  const me = () => memberOf(room.localParticipant.identity);
  const streaming = () => store.getState().screenSharers.some((s) => s.participantId === me());
  /** The members watching `target`'s stream, by what everyone told the room (and we, the store). */
  const viewersOf = (target: string) => {
    const out = new Set<string>();
    for (const [identity, members] of watching) {
      if (members.has(target) && memberOf(identity) !== target) out.add(memberOf(identity));
    }
    if (watchedBy(store.getState(), me()) === target) out.add(me());
    return out;
  };

  /** The members watching ours, as last heard; who dropped out, and when their stop plays. */
  let viewers = new Set<string>();
  const leaving = new Map<string, ReturnType<typeof setTimeout>>();

  const publishViewers = () => {
    const next: Record<string, string[]> = {};
    for (const { participantId } of store.getState().screenSharers) next[participantId] = [...viewersOf(participantId)].sort();
    if (!sameViewers(store.getState().streamViewers, next)) store.setState({ streamViewers: next });
  };

  /** Who watches ours changed. `dropped`: someone left the room, so their stop waits for the grace. */
  const update = ({ cue = true, dropped = false } = {}) => {
    const next = viewersOf(me());
    next.delete(me());
    const audible = cue && streaming() && cuesAllowed(store);
    let joined = false;
    for (const member of next) {
      if (viewers.has(member)) continue;
      const pending = leaving.get(member);
      if (pending) {
        // Back within the grace: they never stopped, as far as the streamer hears.
        clearTimeout(pending);
        leaving.delete(member);
      } else {
        joined = true;
      }
    }
    let left = false;
    for (const member of viewers) {
      if (next.has(member)) continue;
      if (!dropped) {
        left = true;
        continue;
      }
      leaving.set(member, setTimeout(() => {
        leaving.delete(member);
        if (!viewersOf(me()).has(member) && streaming() && cuesAllowed(store)) playViewerLeaveSound();
      }, RECONNECT_GRACE_MS));
    }
    viewers = next;
    if (audible && joined) playViewerJoinSound();
    if (audible && left) playViewerLeaveSound();
    publishViewers();
  };

  const read = (participant: Participant) => parseWatching(participant.attributes[WATCHING_ATTRIBUTE]);
  const note = (participant: Participant, members: Set<string>) => {
    if (members.size > 0) watching.set(participant.identity, members);
    else watching.delete(participant.identity);
  };

  /** Tells the room what we watch now. */
  const tell = async () => {
    if (room.state !== ConnectionState.Connected) return;
    try {
      await room.localParticipant.setAttributes({ [WATCHING_ATTRIBUTE]: watchedBy(store.getState(), me()) ?? "" });
    } catch (e) {
      dbg("voice", "Telling the room which stream we watch failed", e);
    }
  };

  const onConnected = () => {
    // Whoever was already watching when we joined: no cue for them.
    for (const participant of room.remoteParticipants.values()) note(participant, read(participant));
    update({ cue: false });
    if (watchedBy(store.getState(), me())) void tell();
  };
  const onReconnected = () => {
    // A rejoin keeps nothing we said: say it again.
    if (watchedBy(store.getState(), me())) void tell();
  };
  const onJoined = (participant: Participant) => {
    note(participant, read(participant));
    update();
  };
  const onLeft = (participant: Participant) => {
    watching.delete(participant.identity);
    update({ dropped: true });
  };
  const onAttributes = (changed: Record<string, string>, participant: Participant) => {
    if (participant.isLocal || !(WATCHING_ATTRIBUTE in changed)) return;
    note(participant, read(participant));
    update();
  };
  room
    .on(RoomEvent.Connected, onConnected)
    .on(RoomEvent.Reconnected, onReconnected)
    .on(RoomEvent.ParticipantConnected, onJoined)
    .on(RoomEvent.ParticipantDisconnected, onLeft)
    .on(RoomEvent.ParticipantAttributesChanged, onAttributes);

  const stopStore = store.subscribe((state, prev) => {
    if (state.screenSharers !== prev.screenSharers) {
      // Our stream started or stopped, or someone's did: the counts follow.
      update({ cue: false });
    }
    const was = watchedBy(prev, me());
    const now = watchedBy(state, me());
    if (was === now) return;
    void tell();
    publishViewers();
    if (!cuesAllowed(store)) return;
    if (now) playWatchStartSound();
    // A stream that ended says so with its own cue.
    else if (state.screenSharers.some((s) => s.participantId === was)) playWatchStopSound();
  });

  return () => {
    stopStore();
    for (const timer of leaving.values()) clearTimeout(timer);
    leaving.clear();
    room
      .off(RoomEvent.Connected, onConnected)
      .off(RoomEvent.Reconnected, onReconnected)
      .off(RoomEvent.ParticipantConnected, onJoined)
      .off(RoomEvent.ParticipantDisconnected, onLeft)
      .off(RoomEvent.ParticipantAttributesChanged, onAttributes);
  };
}
