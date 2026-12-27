import { useEffect } from "react";
import { create } from "zustand";
import * as api from "@/lib/api/index.js";
import type { ServerChoice } from "@/lib/api/voice.js";
import { dbg } from "@/lib/debug.js";
import { useChatStore } from "@/stores/chat/index.js";

/**
 * What admins choose a machine for, by the field that holds the choice: where calls run, where a
 * room's music comes from, and which one sends uploads (docs/ARCHITECTURE.md, "Voice servers",
 * "Room music", "The live copy"). Uploads have no choice per room.
 */
export type Job = "voiceServer" | "musicServer" | "fileServer";
export type RoomJob = Exclude<Job, "fileServer">;

/** The servers there are for each, as last heard; empty until then, and from servers before them. */
const useLists = create<Record<Job, ServerChoice[]>>(() => ({ voiceServer: [], musicServer: [], fileServer: [] }));
const ask = (job: Job) => LISTS[job]();
const LISTS: Record<Job, () => Promise<ServerChoice[]>> = {
  voiceServer: () => api.getVoiceServers(),
  musicServer: () => api.getMusicServers(),
  fileServer: () => api.getFileServers(),
};

/**
 * The servers to choose from, the first the one used when nobody chose, asked for again each time
 * something showing them opens (`wanted`). Empty when there is no choice to make.
 */
export function useServersFor(job: Job, wanted = true): ServerChoice[] {
  const list = useLists((s) => s[job]);
  useEffect(() => {
    if (!wanted) return;
    ask(job).then(
      (servers) => useLists.setState({ [job]: servers }),
      (e) => dbg("ui", `Listing the choices of ${job} failed`, e),
    );
  }, [job, wanted]);
  return list.length > 1 ? list : NONE;
}

const NONE: ServerChoice[] = [];

/** The one a choice means: itself, or the first for none and for one since taken away. */
export function chosenServer(servers: ServerChoice[], id: string | null | undefined): ServerChoice | undefined {
  return servers.find((s) => s.id === id) ?? servers[0];
}

/**
 * Admins choose the community's default for a job, at once here; put back if the server refuses.
 * Everyone else hears of it in `server_updated`.
 */
export async function setDefaultServer(serverId: string, job: Job, choice: string): Promise<void> {
  const put = (value: string | null | undefined) => useChatStore.setState((s) => ({
    servers: s.servers.map((sv) => (sv.id === serverId ? { ...sv, [job]: value } : sv)),
  }));
  const before = useChatStore.getState().servers.find((sv) => sv.id === serverId)?.[job];
  put(choice);
  try {
    await api.updateServer(serverId, { [job]: choice });
  } catch (e) {
    put(before);
    throw e;
  }
}

/** Admins choose a room's own, null for the default. A call in it moves; queued music stays. */
export async function setRoomServer(serverId: string, channelId: string, job: RoomJob, choice: string | null): Promise<void> {
  const put = (value: string | null | undefined) => useChatStore.setState((s) => ({
    channels: s.channels.map((c) => (c.id === channelId ? { ...c, [job]: value } : c)),
  }));
  const before = useChatStore.getState().channels.find((c) => c.id === channelId)?.[job];
  put(choice);
  try {
    await api.updateChannel(serverId, channelId, { [job]: choice });
  } catch (e) {
    put(before);
    throw e;
  }
}
