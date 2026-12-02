import type { WSServerEvent } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { playPresenceSound } from "@/lib/sounds.js";
import { getSoundboardVolume, playSoundboardClip, soundboardAudioUrl } from "@/lib/soundboard.js";
import { useVoiceStore } from "./store.js";

type VoiceJoinLeaveEvent = Extract<WSServerEvent, { type: "voice_join_leave" }>;
type SoundboardPlayEvent = Extract<WSServerEvent, { type: "soundboard_play" }>;

/** Someone else joined or left the channel we are in. Our own cue plays locally on join/leave. */
export function handleVoiceJoinLeave(event: VoiceJoinLeaveEvent) {
  const { connectedChannelId, isDeafened, room } = useVoiceStore.getState();
  if (connectedChannelId !== event.channelId || isDeafened) return;
  if (event.userId === useAuthStore.getState().user?.id || event.userId === room?.localParticipant.identity) return;
  playPresenceSound(event.action, event.soundUrl);
}

export function handleSoundboardPlay(event: SoundboardPlayEvent) {
  const { connectedChannelId, isDeafened, stopLobbyMusicAction } = useVoiceStore.getState();
  if (connectedChannelId !== event.channelId || isDeafened) return;
  stopLobbyMusicAction();
  playSoundboardClip(soundboardAudioUrl(event), event.volume * getSoundboardVolume());
}
