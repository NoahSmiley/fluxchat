/**
 * Live speaking levels per participant, 0..1, kept outside React state: the speaking monitor
 * writes them every poll (50 ms) and speaking rings read them every frame, so a level change
 * never re-renders anything. Only people currently speaking have a level, so a ring always means
 * speech, never background noise.
 */
const levels = new Map<string, number>();

/** A speaker is always drawn at least this strong, even in the quiet tail of a phrase. */
const MIN_SPEAKING_LEVEL = 0.15;

/** A raw RMS or LiveKit audio level on a decibel scale: -40 dBFS is 0, -6 dBFS is 1. */
export function speechLevel(raw: number): number {
  if (!(raw > 0)) return 0;
  const db = 20 * Math.log10(raw);
  return Math.min(Math.max((db + 40) / 34, 0), 1);
}

/** Replaces the levels with these speakers' raw levels. */
export function setSpeakingLevels(speakers: Iterable<readonly [string, number]>) {
  levels.clear();
  for (const [id, raw] of speakers) levels.set(id, Math.max(MIN_SPEAKING_LEVEL, speechLevel(raw)));
}

export function clearSpeakingLevels() {
  levels.clear();
}

/** The participant's speaking level, or 0 when they aren't speaking (or nothing is measured). */
export function speakingLevel(id: string): number {
  return levels.get(id) ?? 0;
}
