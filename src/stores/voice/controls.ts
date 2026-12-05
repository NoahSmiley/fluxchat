import { playDeafenSound, playMuteSound, playUndeafenSound, playUnmuteSound } from "@/lib/sounds.js";
import { hasPushToTalk } from "@/stores/keybinds.js";
import { useGoLiveStore } from "./native-stream.js";
import { activeSession, refreshParticipants } from "./session.js";
import type { VoiceStore } from "./types.js";

/** The live session, once connected. */
function connectedSession(store: VoiceStore) {
  const session = activeSession();
  return session && store.getState().connectedChannelId === session.channelId ? session : null;
}

export function toggleMute(store: VoiceStore) {
  const session = connectedSession(store);
  if (!session) return;
  const { isMuted } = store.getState();
  session.setMicrophoneMuted(!isMuted);
  store.setState({ isMuted: !isMuted });
  refreshParticipants(store);
  if (isMuted) playUnmuteSound();
  else playMuteSound();
}

/** Push-to-talk and push-to-mute; a no-op while deafened. */
export function setMuted(store: VoiceStore, muted: boolean, silent = false) {
  const session = connectedSession(store);
  const { isMuted, isDeafened } = store.getState();
  if (!session || isMuted === muted || isDeafened) return;
  session.setMicrophoneMuted(muted);
  store.setState({ isMuted: muted });
  refreshParticipants(store);
  if (silent) return;
  if (muted) playMuteSound();
  else playUnmuteSound();
}

/**
 * Deafening silences all remote audio and mutes the mic. Undeafening restores the mute state from
 * before (and stays muted under push-to-talk) unless the user unmuted in between.
 */
export function toggleDeafen(store: VoiceStore) {
  const session = connectedSession(store);
  if (!session) return;
  const { isMuted, isDeafened, audioSettings } = store.getState();

  const deafened = !isDeafened;
  let muted = isMuted;
  if (deafened) {
    session.mutedBeforeDeafen = isMuted;
    muted = true;
  } else if (isMuted) {
    muted = session.mutedBeforeDeafen || hasPushToTalk();
  }
  if (muted !== isMuted) session.setMicrophoneMuted(muted);
  store.setState({ isDeafened: deafened, isMuted: muted });
  session.setDeafened(deafened, audioSettings.speakerVolume);
  refreshParticipants(store);
  if (deafened) playDeafenSound();
  else playUndeafenSound();
}

/** Screen share is the native stream: starting it opens the Go Live picker. */
export async function toggleScreenShare(store: VoiceStore) {
  const { connectedChannelId, isScreenSharing } = store.getState();
  if (!connectedChannelId) return;
  const goLive = useGoLiveStore.getState();
  if (isScreenSharing || goLive.live || goLive.starting) await goLive.stop();
  else goLive.openPicker();
}
