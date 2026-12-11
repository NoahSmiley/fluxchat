import type { VoiceState } from "./types.js";

/**
 * Whether you show as muted: what everyone else in the call sees of you, so your own face, room
 * row, voice panel and mic button show it too. The engine mutes your microphone track whenever it
 * isn't sending (your mute, deafen, a moderator's, push to mute held, push to talk not held), and
 * that mute is what the others' clients show; `transmitting` is the engine's word on it, so this
 * follows the real gate, and clears the moment it opens again. Your own mute setting (`isMuted`)
 * is one reason among these, which only the mute button and the toggle key change.
 */
export function selfMuted(s: Pick<VoiceState, "isMuted" | "isDeafened" | "serverMuted" | "serverDeafened" | "transmitting">): boolean {
  return s.isMuted || s.isDeafened || s.serverMuted || s.serverDeafened || !s.transmitting;
}
