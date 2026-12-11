import { selfMuted, useVoiceStore } from "@/stores/voice/index.js";
import { wakeLevels } from "@/components/ui/avatarLevel.js";

/** Ring strength for someone speaking: the native engine reports who is speaking, not how loud. */
const SPEAKING_LEVEL = 0.5;

let watching = false;

/** The rings sleep while nothing moves; wake them whenever something a speaking level reads changes. */
function watchSources() {
  if (watching) return;
  watching = true;
  useVoiceStore.subscribe((s, prev) => {
    if (s.speakingUserIds !== prev.speakingUserIds || s.isMuted !== prev.isMuted || s.transmitting !== prev.transmitting
      || s.participants !== prev.participants || s.localIdentity !== prev.localIdentity) wakeLevels();
  });
}

const levels = new Map<string, () => number>();

/**
 * A level source for Avatar's `level` prop: a steady level while the participant is flagged as
 * speaking. Read when a ring is woken, so it never re-renders the caller; one function per person,
 * so a row that renders again passes the same one. Someone muted (you the moment you press mute,
 * others the moment it reaches us) has no ring at all, whatever the speaking state still says for
 * the next few milliseconds.
 */
export function speakingLevelOf(userId: string): () => number {
  watchSources();
  let level = levels.get(userId);
  if (!level) {
    level = () => {
      const voice = useVoiceStore.getState();
      // Our own ring lights only while the microphone is actually sent: never while push to talk
      // waits for its key, push to mute is held, or the server holds it back.
      const muted = userId === voice.localIdentity
        ? selfMuted(voice)
        : !!voice.participants.find((p) => p.userId === userId)?.isMuted;
      if (muted) return 0;
      return voice.speakingUserIds.has(userId) ? SPEAKING_LEVEL : 0;
    };
    levels.set(userId, level);
  }
  return level;
}
