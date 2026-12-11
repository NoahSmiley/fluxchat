import { playDeafenSound, playMuteSound, playUndeafenSound, playUnmuteSound } from "@/lib/sounds.js";
import { dbg } from "@/lib/debug.js";
import { pushToTalkKey, useKeybindsStore } from "@/stores/keybinds.js";
import { useGoLiveStore } from "./native-stream.js";
import { activeSession, refreshParticipants } from "./session.js";
import type { HoldKey, VoiceStore } from "./types.js";

/** The live session, once connected. */
function connectedSession(store: VoiceStore) {
  const session = activeSession();
  return session && store.getState().connectedChannelId === session.channelId ? session : null;
}

/**
 * The user's own mute. It is one layer of the engine's gate: unmuting never opens push to talk,
 * whose key still decides, nor a mute or deafen from the server.
 */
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

/** Who holds a hold key, one bit each, as the engine counts its layers. */
const WINDOW = 1;
const HOOK = 2;

function noteHeld(store: VoiceStore, key: HoldKey, holder: number, down: boolean) {
  const { heldKeys } = store.getState();
  const held = down ? heldKeys[key] | holder : heldKeys[key] & ~holder;
  if (held !== heldKeys[key]) store.setState({ heldKeys: { ...heldKeys, [key]: held } });
}

/**
 * The bound push-to-talk or push-to-mute key went down or up in the app window. Only that key's
 * layer of the engine's gate moves (the global hook moves its own); the engine says what it then
 * sends (`transmitting`).
 */
export function holdKey(store: VoiceStore, key: HoldKey, down: boolean) {
  const session = connectedSession(store);
  if (!session) return;
  dbg("keys", `${key === "talk" ? "Push to talk" : "Push to mute"} ${down ? "down" : "up"} in the window`);
  session.setHold(key, down);
  noteHeld(store, key, WINDOW, down);
}

/** The global hook's report of a hold key: the shell has moved the engine's gate already. */
export function globalHold(store: VoiceStore, key: HoldKey, down: boolean) {
  if (!connectedSession(store)) return;
  noteHeld(store, key, HOOK, down);
}

/**
 * Deafening silences all remote audio and mutes the mic. Undeafening restores the mute from before
 * unless the user unmuted in between. The engine holds the microphone back while deafened whatever
 * the mute says, and push to talk keeps holding it back after.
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
    muted = session.mutedBeforeDeafen;
  }
  if (muted !== isMuted) session.setMicrophoneMuted(muted);
  store.setState({ isDeafened: deafened, isMuted: muted });
  session.setDeafened(deafened, audioSettings.speakerVolume);
  refreshParticipants(store);
  if (deafened) playDeafenSound();
  else playUndeafenSound();
}

/**
 * The push to talk switch, from Settings or the mic button's menu, in a call or not: it applies at
 * once (applyAudioSetting sends the engine its input mode). Turned on with no key bound, the next
 * key or button pressed becomes the key; until then voice activity carries on.
 */
export function setPushToTalk(store: VoiceStore, on: boolean) {
  store.getState().updateAudioSetting("pushToTalk", on);
  const keybinds = useKeybindsStore.getState();
  if (on && !pushToTalkKey()) keybinds.startRecording("push-to-talk");
  else if (!on && keybinds.recording === "push-to-talk") keybinds.stopRecording();
  dbg("keys", `Push to talk ${on ? "on" : "off"}${on && !pushToTalkKey() ? ", waiting for a key" : ""}`);
}

/** Screen share is the native stream: starting it opens the Go Live picker. */
export async function toggleScreenShare(store: VoiceStore) {
  const { connectedChannelId, isScreenSharing } = store.getState();
  if (!connectedChannelId) return;
  const goLive = useGoLiveStore.getState();
  if (isScreenSharing || goLive.live || goLive.starting) await goLive.stop();
  else goLive.openPicker();
}
