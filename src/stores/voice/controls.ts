import type { Room } from "livekit-client";
import { dbg } from "@/lib/debug.js";
import { playDeafenSound, playMuteSound, playUndeafenSound, playUnmuteSound } from "@/lib/sounds.js";
import { hasPushToTalk } from "@/stores/keybinds.js";
import { syncParticipants } from "./participants.js";
import { activeSession } from "./session.js";
import type { VoiceStore } from "./types.js";

/** Mutes through LiveKit, which tells everyone else (unlike voice gating). */
function setMicrophoneMuted(room: Room, muted: boolean) {
  room.localParticipant.setMicrophoneEnabled(!muted).catch((e) => dbg("voice", "setMicrophoneEnabled failed", e));
}

export function toggleMute(store: VoiceStore) {
  const { room, isMuted } = store.getState();
  if (!room) return;
  setMicrophoneMuted(room, !isMuted);
  store.setState({ isMuted: !isMuted });
  syncParticipants(store);
  if (isMuted) playUnmuteSound();
  else playMuteSound();
}

/** Push-to-talk and push-to-mute; a no-op while deafened. */
export function setMuted(store: VoiceStore, muted: boolean, silent = false) {
  const { room, isMuted, isDeafened } = store.getState();
  if (!room || isMuted === muted || isDeafened) return;
  setMicrophoneMuted(room, muted);
  store.setState({ isMuted: muted });
  syncParticipants(store);
  if (silent) return;
  if (muted) playMuteSound();
  else playUnmuteSound();
}

/**
 * Deafening silences all remote audio and mutes the mic. Undeafening restores the mute state from
 * before (and stays muted under push-to-talk) unless the user unmuted in between.
 */
export function toggleDeafen(store: VoiceStore) {
  const { room, isMuted, isDeafened, audioSettings } = store.getState();
  const session = activeSession();
  if (!room || !session) return;

  const deafened = !isDeafened;
  let muted = isMuted;
  if (deafened) {
    session.mutedBeforeDeafen = isMuted;
    muted = true;
  } else if (isMuted) {
    muted = session.mutedBeforeDeafen || hasPushToTalk();
  }
  if (muted !== isMuted) setMicrophoneMuted(room, muted);
  store.setState({ isDeafened: deafened, isMuted: muted });
  session.remoteAudio.setMasterVolume(deafened ? 0 : audioSettings.speakerVolume);
  room.localParticipant.setMetadata(JSON.stringify({ deafened }))
    .catch((e) => dbg("voice", "Publishing deafen state failed", e));
  syncParticipants(store);
  if (deafened) playDeafenSound();
  else playUndeafenSound();
}
