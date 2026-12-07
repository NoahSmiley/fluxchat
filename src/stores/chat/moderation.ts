import type { WSServerEventOf } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useDMStore } from "@/stores/dm/store.js";
import { channelSnapshots, serverSnapshots, useChatStore } from "./store.js";

/**
 * You are no longer in a server: you left it, or an admin removed you. It goes from your list with
 * everything kept of it, its call hangs up if you were in one, and with nothing else open you land
 * in your direct messages.
 */
export function leftServer(serverId: string) {
  const state = useChatStore.getState();
  const open = state.activeServerId === serverId;
  const channels = open ? state.channels : (serverSnapshots.get(serverId)?.channels ?? []);
  const channelIds = new Set(channels.map((c) => c.id));
  serverSnapshots.delete(serverId);
  for (const id of channelIds) channelSnapshots.delete(id);
  useChatStore.setState((s) => ({
    servers: s.servers.filter((sv) => sv.id !== serverId),
    ...(open && {
      activeServerId: null, activeChannelId: null, channels: [], messages: [], members: [], reactions: {},
      searchQuery: "", searchFilters: {}, searchResults: null,
    }),
  }));
  // The server has already taken you out of the room; this ends the call on your side.
  void import("@/stores/voice/store.js").then(({ useVoiceStore }) => {
    const voice = useVoiceStore.getState();
    if (voice.connectedChannelId && channelIds.has(voice.connectedChannelId)) voice.leaveVoiceChannel();
  });
  const dms = useDMStore.getState();
  if (!useChatStore.getState().activeServerId && !dms.showingDMs) dms.showDMs();
}

/** Someone left the server or was removed from it. If it was you, the server goes. */
export function handleMemberLeft({ serverId, userId }: WSServerEventOf<"member_left">) {
  if (userId === useAuthStore.getState().user?.id) return leftServer(serverId);
  if (serverId !== useChatStore.getState().activeServerId) return;
  useChatStore.setState((s) => ({ members: s.members.filter((m) => m.userId !== userId) }));
}
