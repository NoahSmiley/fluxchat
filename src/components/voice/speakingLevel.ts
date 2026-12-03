import { useVoiceStore } from "@/stores/voice/index.js";
import { speakingLevel } from "@/stores/voice/levels.js";

/** Ring strength for someone flagged as speaking without a measured level (the native engine
 *  reports who is speaking, not how loud). */
const UNMEASURED_SPEAKING_LEVEL = 0.5;

/**
 * A level source for Avatar's `level` prop: the measured speaking level, or a steady one while
 * the participant is flagged as speaking. Polled per frame, so it never re-renders the caller.
 */
export function speakingLevelOf(userId: string): () => number {
  return () =>
    speakingLevel(userId) || (useVoiceStore.getState().speakingUserIds.has(userId) ? UNMEASURED_SPEAKING_LEVEL : 0);
}
