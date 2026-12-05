import { useVoiceStore } from "@/stores/voice/index.js";
import { onSpeakingLevels, speakingLevel } from "@/stores/voice/levels.js";
import { wakeLevels } from "@/components/ui/avatarLevel.js";

/** Ring strength for someone flagged as speaking without a measured level (the native engine
 *  reports who is speaking, not how loud). */
const UNMEASURED_SPEAKING_LEVEL = 0.5;

/** Tells the ring to switch off at once (avatarLevel.ts), instead of fading like a sentence's end. */
const OFF_NOW = -1;

let watching = false;

/** The rings sleep while nothing moves; wake them whenever something a speaking level reads changes. */
function watchSources() {
  if (watching) return;
  watching = true;
  onSpeakingLevels(wakeLevels);
  useVoiceStore.subscribe((s, prev) => {
    if (s.speakingUserIds !== prev.speakingUserIds || s.isMuted !== prev.isMuted
      || s.participants !== prev.participants || s.localIdentity !== prev.localIdentity) wakeLevels();
  });
}

/**
 * A level source for Avatar's `level` prop: the measured speaking level, or a steady one while
 * the participant is flagged as speaking. Polled per frame, so it never re-renders the caller.
 * Someone muted (you the moment you press mute, others the moment it reaches us) has no ring at
 * all, whatever the speaking state still says for the next few milliseconds.
 */
export function speakingLevelOf(userId: string): () => number {
  watchSources();
  return () => {
    const voice = useVoiceStore.getState();
    const muted = userId === voice.localIdentity
      ? voice.isMuted
      : !!voice.participants.find((p) => p.userId === userId)?.isMuted;
    if (muted) return OFF_NOW;
    return speakingLevel(userId) || (voice.speakingUserIds.has(userId) ? UNMEASURED_SPEAKING_LEVEL : 0);
  };
}
