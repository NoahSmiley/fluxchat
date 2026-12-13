import type { VoiceState } from "./types.js";

/**
 * How loud the call plays on this computer: Voice & Audio's output Volume (0 to 2), or 0 while
 * deafened, by yourself or by a moderator. It is the master over everything the call plays: the
 * engine's voices (it takes the volume and the deafen itself), the room's music (times the music
 * volume), the soundboard and intro and exit sounds (times their own), screen share audio and the
 * waiting-room loop. Flux's own interface tones (chimes, ticks) keep their quiet fixed levels.
 */
export function callOutputLevel(s: Pick<VoiceState, "audioSettings" | "isDeafened" | "serverDeafened">): number {
  return s.isDeafened || s.serverDeafened ? 0 : s.audioSettings.speakerVolume;
}
