import type { WSServerEventOf } from "@/types/shared.js";
import { useChatStore } from "./store.js";
import { voiceStore } from "./voice.js";

export function handleChannelUpdate({ channelId, name, bitrate }: WSServerEventOf<"channel_update">) {
  useChatStore.setState((s) => ({
    channels: s.channels.map((c) => (c.id === channelId ? { ...c, ...(name != null && { name }), bitrate } : c)),
  }));
  if (bitrate == null) return;
  voiceStore().then((voice) => {
    if (voice.connectedChannelId === channelId) voice.applyBitrate(bitrate);
  });
}

export function handleRoomCreated({ channel }: WSServerEventOf<"room_created">) {
  if (channel.serverId !== useChatStore.getState().activeServerId) return;
  useChatStore.setState((s) => (s.channels.some((c) => c.id === channel.id) ? s : { channels: [...s.channels, channel] }));
}

export function handleRoomDeleted({ channelId, serverId }: WSServerEventOf<"room_deleted">) {
  const { activeServerId, activeChannelId, channels, selectChannel } = useChatStore.getState();
  if (serverId !== activeServerId) return;

  const wasActive = activeChannelId === channelId;
  useChatStore.setState({
    channels: channels.filter((c) => c.id !== channelId),
    ...(wasActive && { activeChannelId: null, messages: [], reactions: {} }),
  });
  if (wasActive) {
    const fallback = channels.find((c) => c.type === "text");
    if (fallback) selectChannel(fallback.id);
  }

  voiceStore().then((voice) => {
    if (voice.connectedChannelId === channelId) voice.leaveVoiceChannel();
  });
}

/** The room's runner left; it now belongs to whoever has been in it longest. */
export function handleRoomCreatorChanged({ channelId, creatorId }: WSServerEventOf<"room_creator_changed">) {
  useChatStore.setState((s) => ({
    channels: s.channels.map((c) => (c.id === channelId ? { ...c, creatorId } : c)),
  }));
}

export function handleRoomLockToggled({ channelId, isLocked }: WSServerEventOf<"room_lock_toggled">) {
  useChatStore.setState((s) => ({
    channels: s.channels.map((c) => (c.id === channelId ? { ...c, isLocked } : c)),
  }));
}
