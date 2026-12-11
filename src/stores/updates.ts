import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { dbg } from "@/lib/debug.js";
import { useUIStore } from "./ui.js";

/**
 * Where updates stand, as the shell says (`Status` in src-tauri/src/updater/flow.rs). The shell
 * checks, downloads and installs by itself (at launch, behind its splash, and hourly while Flux
 * runs); the page only shows it: Settings, Updates and Debug, and "Restart to update" in the
 * titlebar once an update is ready.
 */
export interface UpdateStatus {
  /** The version running. */
  version: string;
  state: "idle" | "checking" | "up-to-date" | "downloading" | "ready" | "failed";
  /** The update's version, while it downloads and once it is ready. */
  available: string | null;
  /** The download's percent, when its size is known. */
  progress: number | null;
  /** When a check last got an answer (ms since the epoch). */
  lastCheck: number | null;
  /** What went wrong the last time, until a check gets an answer. */
  error: string | null;
}

interface UpdatesState {
  /** Null until the shell answers. */
  status: UpdateStatus | null;
  /** "Restart to update" was asked for and is under way. */
  restarting: boolean;
  /** Why the last "Restart to update" didn't (a call, another Flux window open). */
  restartError: string | null;
  checkNow: () => Promise<void>;
  /** Installs the ready update and starts Flux again on it. The shell refuses during a call. */
  restart: () => Promise<void>;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const useUpdatesStore = create<UpdatesState>()((set, get) => ({
  status: null,
  restarting: false,
  restartError: null,
  checkNow: async () => {
    try {
      await invoke("update_check_now");
    } catch (e) {
      dbg("updates", "Check now failed", e);
    }
  },
  restart: async () => {
    if (get().restarting) return;
    set({ restarting: true, restartError: null });
    try {
      await invoke("update_restart");
    } catch (e) {
      set({ restartError: errorMessage(e) });
    } finally {
      set({ restarting: false });
    }
  },
}));

/**
 * Follows the shell's update status, and tells it the channel picked in Settings (now, for the
 * next launch's check, and on every change). Returns what stops it.
 */
export function startUpdates(): () => void {
  let stopped = false;
  let unlisten: (() => void) | null = null;
  listen<UpdateStatus>("update-status", ({ payload }) => useUpdatesStore.setState({ status: payload }))
    .then((stop) => (stopped ? stop() : (unlisten = stop)))
    .catch((e) => dbg("updates", "Couldn't follow the update status", e));
  // An event that came first is newer than this answer.
  invoke<UpdateStatus>("update_status")
    .then((status) => {
      if (!stopped && status) useUpdatesStore.setState((s) => (s.status ? s : { status }));
    })
    .catch((e) => dbg("updates", "Couldn't read the update status", e));

  const sendChannel = (beta: boolean) =>
    invoke("update_set_channel", { beta }).catch((e) => dbg("updates", "Couldn't set the update channel", e));
  sendChannel(useUIStore.getState().betaUpdates);
  const unsubscribe = useUIStore.subscribe((state, prev) => {
    if (state.betaUpdates !== prev.betaUpdates) sendChannel(state.betaUpdates);
  });
  return () => {
    stopped = true;
    unlisten?.();
    unsubscribe();
  };
}
