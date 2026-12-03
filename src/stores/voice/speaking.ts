import type { Room } from "livekit-client";
import type { VoiceStore } from "./types.js";
import { clearSpeakingLevels, setSpeakingLevels } from "./levels.js";

const POLL_MS = 50;
const SMOOTHING = 0.35; // weight of the newest sample in the moving average
const START_LEVEL = 0.06; // a silent participant must exceed this to start speaking...
const STOP_LEVEL = 0.025; // ...and fall below this to stop
const HOLD_MS = 500; // keep speaking this long after the level drops

/** Turns noisy audio levels into a flicker-free set of speaking participants. */
export class SpeakingDetector {
  private readonly smoothed = new Map<string, number>();
  private readonly lastLoudAt = new Map<string, number>();
  private speaking = new Set<string>();

  /** Takes one level per present participant; returns the speaking set when it changed. */
  update(levels: Iterable<readonly [string, number]>, now: number): Set<string> | null {
    const next = new Set<string>();
    for (const [id, raw] of levels) {
      const level = SMOOTHING * raw + (1 - SMOOTHING) * (this.smoothed.get(id) ?? 0);
      this.smoothed.set(id, level);
      if (level > (this.speaking.has(id) ? STOP_LEVEL : START_LEVEL)) {
        next.add(id);
        this.lastLoudAt.set(id, now);
        continue;
      }
      const loudAt = this.lastLoudAt.get(id);
      if (loudAt === undefined) continue;
      if (now - loudAt < HOLD_MS) next.add(id);
      else this.lastLoudAt.delete(id);
    }
    const changed = next.size !== this.speaking.size || [...next].some((id) => !this.speaking.has(id));
    this.speaking = next;
    return changed ? next : null;
  }

  /** Each current speaker with their smoothed level, for drawing speaking rings. */
  speakerLevels(): [string, number][] {
    return [...this.speaking].map((id) => [id, this.smoothed.get(id) ?? 0]);
  }
}

/**
 * Publishes `speakingUserIds` (and `lastSpokeAt` for the local user), and every speaker's level
 * for speaking rings (levels.ts). The local level comes from the mic meter for instant feedback;
 * remote levels are LiveKit's server-side measurements.
 */
export function startSpeakingMonitor(room: Room, localLevel: () => number, store: VoiceStore): () => void {
  const detector = new SpeakingDetector();
  const timer = setInterval(() => {
    const localId = room.localParticipant.identity;
    const { isMuted, speakingUserIds } = store.getState();
    const levels: [string, number][] = [[localId, isMuted ? 0 : localLevel()]];
    for (const participant of room.remoteParticipants.values()) {
      levels.push([participant.identity, participant.audioLevel]);
    }
    const now = Date.now();
    const speaking = detector.update(levels, now);
    setSpeakingLevels(detector.speakerLevels());
    if (!speaking) return;
    const startedSpeaking = speaking.has(localId) && !speakingUserIds.has(localId);
    store.setState({ speakingUserIds: speaking, ...(startedSpeaking && { lastSpokeAt: now }) });
  }, POLL_MS);
  return () => {
    clearInterval(timer);
    clearSpeakingLevels();
  };
}
