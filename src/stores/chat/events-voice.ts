import type { WSServerEventOf } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { playJoinBeep, playJoinSound, playLeaveBeep, playLeaveSound } from "@/lib/sounds.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "./store.js";
import { voiceStore } from "./voice.js";

const TOAST_TTL_MS = 15_000;
/** Lets the join/leave beep finish before a custom intro/exit sound starts. */
const CUSTOM_SOUND_DELAY_MS = 180;

export function handleRoomKnock({ channelId, userId, username }: WSServerEventOf<"room_knock">) {
  const timestamp = Date.now();
  useChatStore.setState((s) => ({ roomKnocks: [...s.roomKnocks, { channelId, userId, username, timestamp }] }));
  setTimeout(() => useChatStore.getState().dismissKnock(timestamp), TOAST_TTL_MS);
}

export function handleRoomInvite({ channelId, channelName, inviterUsername, serverId }: WSServerEventOf<"room_invite">) {
  const timestamp = Date.now();
  useChatStore.setState((s) => ({
    roomInvites: [...s.roomInvites, { channelId, channelName, inviterUsername, serverId, timestamp }],
  }));
  setTimeout(() => useChatStore.getState().dismissRoomInvite(timestamp), TOAST_TTL_MS);
}

export function handleRoomKnockAccepted({ channelId }: WSServerEventOf<"room_knock_accepted">) {
  voiceStore().then((voice) => voice.joinVoiceChannel(channelId));
}

export function handleRoomForceMove({ targetChannelId }: WSServerEventOf<"room_force_move">) {
  voiceStore().then((voice) => voice.joinVoiceChannel(targetChannelId));
}

export function handleSoundboardPlay(event: WSServerEventOf<"soundboard_play">) {
  voiceStore().then((voice) => {
    if (voice.connectedChannelId !== event.channelId) return;
    voice.stopLobbyMusicAction();
    const masterVolume = parseFloat(localStorage.getItem("soundboard-master-volume") ?? "1");
    const audio = new Audio(`${API_BASE}/files/${event.audioAttachmentId}/${event.audioFilename}`);
    audio.volume = Math.min(1, event.volume * masterVolume);
    audio.play().catch(() => {});
  });
}

export function handleVoiceJoinLeave({ channelId, userId, action, soundUrl }: WSServerEventOf<"voice_join_leave">) {
  voiceStore().then((voice) => {
    if (voice.connectedChannelId !== channelId || voice.isDeafened) return;
    // Our own join/leave sounds are played locally by the voice connection.
    if (userId === useAuthStore.getState().user?.id || userId === voice.room?.localParticipant?.identity) return;

    if (!soundUrl) {
      if (action === "join") playJoinSound();
      else playLeaveSound();
      return;
    }
    if (action === "join") playJoinBeep();
    else playLeaveBeep();
    setTimeout(() => playRemoteSound(`${API_BASE}${soundUrl}`), CUSTOM_SOUND_DELAY_MS);
  });
}

async function playRemoteSound(url: string) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blobUrl = URL.createObjectURL(await res.blob());
    const revoke = () => URL.revokeObjectURL(blobUrl);
    const audio = new Audio(blobUrl);
    audio.volume = 0.5;
    audio.onended = revoke;
    audio.onerror = revoke;
    await audio.play();
  } catch {
    // A missing or unplayable custom sound just stays silent.
  }
}
