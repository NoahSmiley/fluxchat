import { useEffect } from "react";
import { useChatStore } from "@/stores/chat/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { isTauri } from "@/lib/tauri.js";

const IDLE_AFTER_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 30 * 1000;
/** The desktop app's IPC isn't dependable in the first seconds after launch. */
const IPC_READY_DELAY_MS = 5_000;
const ACTIVITY_EVENTS = ["mousemove", "keydown", "mousedown", "touchstart", "scroll"] as const;

// An invoke() still in flight while the page reloads throws an uncatchable ipc://
// fetch error, so polling stops as soon as the page starts unloading.
let unloading = false;
window.addEventListener("beforeunload", () => { unloading = true; });

const myStatus = () => {
  const userId = useAuthStore.getState().user?.id;
  return userId ? useChatStore.getState().userStatuses[userId] : undefined;
};

/** Desktop: the OS's idle time, so activity in other apps counts. */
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

/** Browser: input inside the page is all we can see. */
function watchPageActivity(onIdleTime: (ms: number) => void) {
  let lastActivity = Date.now();
  const onActivity = () => {
    lastActivity = Date.now();
    onIdleTime(0);
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") onActivity();
  };

  for (const type of ACTIVITY_EVENTS) document.addEventListener(type, onActivity, { passive: true });
  document.addEventListener("visibilitychange", onVisibilityChange);
  const interval = setInterval(() => onIdleTime(Date.now() - lastActivity), POLL_INTERVAL_MS);

  return () => {
    for (const type of ACTIVITY_EVENTS) document.removeEventListener(type, onActivity);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    clearInterval(interval);
  };
}

/**
 * Sets you idle after ten minutes without input or speaking in voice, and back to
 * online once you're active again, unless you picked the idle status yourself.
 */
export function useIdleDetection() {
  useEffect(() => {
    let autoIdle = false;

    function onIdleTime(inputIdleMs: number) {
      const { lastSpokeAt } = useVoiceStore.getState();
      const idleMs = Math.min(inputIdleMs, lastSpokeAt > 0 ? Date.now() - lastSpokeAt : Infinity);
      if (idleMs >= IDLE_AFTER_MS && myStatus() === "online") {
        autoIdle = true;
        useChatStore.getState().setMyStatus("idle");
      } else if (idleMs < IDLE_AFTER_MS && autoIdle) {
        autoIdle = false;
        useChatStore.getState().setMyStatus("online");
      }
    }

    return isTauri ? watchSystemIdle(onIdleTime) : watchPageActivity(onIdleTime);
  }, []);
}
