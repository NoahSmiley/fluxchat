import type { WSServerEventOf } from "@/types/shared.js";
import { useChatStore } from "./store.js";
import { voiceStore } from "./voice.js";

// Join/leave cues and soundboard playback belong to the voice store.
export { handleSoundboardPlay, handleVoiceJoinLeave } from "@/stores/voice/gateway-sounds.js";

const TOAST_TTL_MS = 15_000;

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
