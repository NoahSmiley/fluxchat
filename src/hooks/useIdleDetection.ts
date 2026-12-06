import { useEffect } from "react";
import { useChatStore } from "@/stores/chat/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useVoiceStore } from "@/stores/voice/index.js";

const IDLE_AFTER_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 30 * 1000;
/** The desktop app's IPC isn't dependable in the first seconds after launch. */
const IPC_READY_DELAY_MS = 5_000;

// An invoke() still in flight while the page reloads throws an uncatchable ipc://
// fetch error, so polling stops as soon as the page starts unloading.
let unloading = false;
window.addEventListener("beforeunload", () => { unloading = true; });

/**
 * Who the app last set idle on its own. Idle is saved on the server, so it outlives a restart;
 * remembering that it was automatic lets the first input after the next launch clear it.
 */
const AUTO_IDLE_KEY = "flux-auto-idle";

function autoIdleWasSet(userId: string): boolean {
  try {
    return localStorage.getItem(AUTO_IDLE_KEY) === userId;
  } catch {
    return false;
  }
}

function rememberAutoIdle(userId: string | null) {
  try {
    if (userId) localStorage.setItem(AUTO_IDLE_KEY, userId);
    else localStorage.removeItem(AUTO_IDLE_KEY);
  } catch {
    // Not remembered: a restart then keeps the idle status until you pick another.
  }
}

/** The OS's idle time, so activity in other apps counts. */
function watchSystemIdle(onIdleTime: (ms: number) => void) {
  let cancelled = false;
  let interval: ReturnType<typeof setInterval> | undefined;

  async function check() {
    if (cancelled || unloading) return;
    const { invoke } = await import("@tauri-apps/api/core");
    if (cancelled || unloading) return;
    const idleMs = await invoke<number>("get_system_idle_ms").catch(() => null);
    if (idleMs !== null && !cancelled && !unloading) onIdleTime(idleMs);
  }

  const startup = setTimeout(() => {
    if (cancelled || unloading) return;
    check();
    interval = setInterval(check, POLL_INTERVAL_MS);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
  }, IPC_READY_DELAY_MS);

  return () => {
    cancelled = true;
    clearTimeout(startup);
    clearInterval(interval);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
}

/**
 * Sets you idle after ten minutes without input or speaking in voice, and back to
 * online once you're active again (after a restart too), unless you picked the idle status
 * yourself or have picked another status since.
 */
export function useIdleDetection() {
  useEffect(() => {
    function onIdleTime(inputIdleMs: number) {
      const userId = useAuthStore.getState().user?.id;
      if (!userId) return;
      const status = useChatStore.getState().userStatuses[userId];
      const { lastSpokeAt } = useVoiceStore.getState();
      const idleMs = Math.min(inputIdleMs, lastSpokeAt > 0 ? Date.now() - lastSpokeAt : Infinity);
      if (idleMs >= IDLE_AFTER_MS && status === "online") {
        rememberAutoIdle(userId);
        useChatStore.getState().setMyStatus("idle");
      } else if (idleMs < IDLE_AFTER_MS && status !== undefined && autoIdleWasSet(userId)) {
        rememberAutoIdle(null);
        if (status === "idle") useChatStore.getState().setMyStatus("online");
      }
    }

    return watchSystemIdle(onIdleTime);
  }, []);
}
