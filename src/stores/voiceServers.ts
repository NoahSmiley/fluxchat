import { useEffect } from "react";
import { create } from "zustand";
import * as api from "@/lib/api/index.js";
import type { VoiceServer } from "@/lib/api/voice.js";
import { dbg } from "@/lib/debug.js";
import { useChatStore } from "@/stores/chat/index.js";

/** The voice servers there are, as last heard; empty until then, and from servers before them. */
const useVoiceServerList = create<{ list: VoiceServer[] }>(() => ({ list: [] }));

/**
 * The voice servers to choose from, the first the one used when nobody chose, asked for again each
 * time something showing them opens (`wanted`). Empty when there is no choice to make.
 */
export function useVoiceServers(wanted = true): VoiceServer[] {
  const list = useVoiceServerList((s) => s.list);
  useEffect(() => {
    if (!wanted) return;
    api.getVoiceServers().then(
      (servers) => useVoiceServerList.setState({ list: servers }),
      (e) => dbg("voice", "Listing the voice servers failed", e),
    );
  }, [wanted]);
  return list.length > 1 ? list : NONE;
}

const NONE: VoiceServer[] = [];

/** The one a choice means: itself, or the first for none and for one since taken away. */
export function chosenVoiceServer(servers: VoiceServer[], id: string | null | undefined): VoiceServer | undefined {
  return servers.find((s) => s.id === id) ?? servers[0];
}

/**
 * Admins choose the voice server calls go on by default, at once here; put back if the server
 * refuses. Everyone else hears of it in `server_updated`.
 */
export async function setDefaultVoiceServer(serverId: string, voiceServer: string): Promise<void> {
  const put = (value: string | null | undefined) => useChatStore.setState((s) => ({
    servers: s.servers.map((sv) => (sv.id === serverId ? { ...sv, voiceServer: value } : sv)),
  }));
  const before = useChatStore.getState().servers.find((sv) => sv.id === serverId)?.voiceServer;
  put(voiceServer);
  try {
    await api.updateServer(serverId, { voiceServer });
  } catch (e) {
    put(before);
    throw e;
  }
}

/** Admins choose a room's voice server, null for the default; a call in it moves there. */
export async function setRoomVoiceServer(serverId: string, channelId: string, voiceServer: string | null): Promise<void> {
  const put = (value: string | null | undefined) => useChatStore.setState((s) => ({
    channels: s.channels.map((c) => (c.id === channelId ? { ...c, voiceServer: value } : c)),
  }));
  const before = useChatStore.getState().channels.find((c) => c.id === channelId)?.voiceServer;
  put(voiceServer);
  try {
    await api.updateChannel(serverId, channelId, { voiceServer });
  } catch (e) {
    put(before);
    throw e;
  }
}
