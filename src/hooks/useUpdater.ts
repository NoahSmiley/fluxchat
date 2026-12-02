import { useState, useCallback, useEffect, useRef } from "react";

const STABLE_ENDPOINT = "https://github.com/NoahSmiley/fluxchat/releases/latest/download/latest.json";
const BETA_ENDPOINT = "https://github.com/NoahSmiley/fluxchat/releases/download/latest-beta/latest.json";

export type UpdateStatus = "idle" | "checking" | "available" | "downloading" | "ready" | "error" | "up-to-date";

interface UpdateState {
  status: UpdateStatus;
  version: string | null;
  error: string | null;
  progress: number;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Drives the desktop shell's update commands (check, download+install, relaunch). */
export function useUpdater(beta = false) {
  const [state, setState] = useState<UpdateState>({ status: "idle", version: null, error: null, progress: 0 });
  const endpoint = beta ? BETA_ENDPOINT : STABLE_ENDPOINT;
  const stopProgressRef = useRef<(() => void) | null>(null);

  const stopListeningForProgress = useCallback(() => {
    stopProgressRef.current?.();
    stopProgressRef.current = null;
  }, []);

  useEffect(() => stopListeningForProgress, [stopListeningForProgress]);

  const checkForUpdate = useCallback(async () => {
    setState((s) => ({ ...s, status: "checking", error: null }));
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const update = await invoke<{ version: string } | null>("check_for_update", { endpoint });
      setState((s) => (update ? { ...s, status: "available", version: update.version } : { ...s, status: "up-to-date" }));
    } catch (e) {
      setState((s) => ({ ...s, status: "error", error: errorMessage(e) }));
    }
  }, [endpoint]);

  const downloadAndInstall = useCallback(async () => {
    setState((s) => ({ ...s, status: "downloading", progress: 0 }));
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const { listen } = await import("@tauri-apps/api/event");
      stopListeningForProgress();
      stopProgressRef.current = await listen<{ downloaded: number; total: number | null }>("update-progress", ({ payload }) => {
        const progress = payload.total ? Math.round((payload.downloaded / payload.total) * 100) : 0;
        setState((s) => ({ ...s, progress }));
      });
      await invoke("download_and_install_update", { endpoint });
      setState((s) => ({ ...s, status: "ready", progress: 100 }));
    } catch (e) {
      setState((s) => ({ ...s, status: "error", error: errorMessage(e) }));
    } finally {
      stopListeningForProgress();
    }
  }, [endpoint, stopListeningForProgress]);

  const relaunch = useCallback(async () => {
    try {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch {
      setState((s) => ({ ...s, error: "Please restart the app manually." }));
    }
  }, []);

  return { ...state, checkForUpdate, downloadAndInstall, relaunch };
}
