import { useVoiceStore } from "@/stores/voice/index.js";
import { speakingLevel } from "@/stores/voice/levels.js";

/** Ring strength for someone flagged as speaking without a measured level (the native engine
 *  reports who is speaking, not how loud). */
const UNMEASURED_SPEAKING_LEVEL = 0.5;

/** Tells the ring to switch off at once (avatarLevel.ts), instead of fading like a sentence's end. */
const OFF_NOW = -1;

/**
 * A level source for Avatar's `level` prop: the measured speaking level, or a steady one while
 * the participant is flagged as speaking. Polled per frame, so it never re-renders the caller.
 * Someone muted (you the moment you press mute, others the moment it reaches us) has no ring at
 * all, whatever the speaking state still says for the next few milliseconds.
 */
export function speakingLevelOf(userId: string): () => number {
  return () => {
    const voice = useVoiceStore.getState();
    const muted = userId === voice.localIdentity
      ? voice.isMuted
      : !!voice.participants.find((p) => p.userId === userId)?.isMuted;
    if (muted) return OFF_NOW;
    return speakingLevel(userId) || (voice.speakingUserIds.has(userId) ? UNMEASURED_SPEAKING_LEVEL : 0);
  };
}
