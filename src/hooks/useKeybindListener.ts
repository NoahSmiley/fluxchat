import { useEffect } from "react";
import { useKeybindsStore, type KeybindAction, type KeybindEntry } from "@/stores/keybinds.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { isTauri } from "@/lib/tauri.js";

type HoldAction = "push-to-talk" | "push-to-mute";

const isHoldAction = (action: KeybindAction): action is HoldAction =>
  action === "push-to-talk" || action === "push-to-mute";

const isTextInput = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);

function keyLabel(e: KeyboardEvent): string {
  if (e.code.startsWith("Key")) return e.code.slice(3);
  if (e.code.startsWith("Digit")) return e.code.slice(5);
  return e.code;
}

const mouseCode = (button: number) => `Mouse${button}`;

// Gamers call right click "Mouse 2" and middle click "Mouse 3".
const MOUSE_LABELS: Record<number, string> = { 0: "Mouse 1", 1: "Mouse 3", 2: "Mouse 2", 3: "Mouse 4", 4: "Mouse 5" };
const mouseLabel = (button: number) => MOUSE_LABELS[button] ?? `Mouse ${button + 1}`;

/** Holding push-to-talk unmutes and holding push-to-mute mutes; letting go undoes it. */
function hold(action: HoldAction, down: boolean) {
  useVoiceStore.getState().setMuted(action === "push-to-talk" ? !down : down, true);
}

function holdKeybind() {
  return useKeybindsStore.getState().keybinds.find(
    (kb): kb is KeybindEntry & { action: HoldAction; key: string } => isHoldAction(kb.action) && !!kb.key,
  );
}

// On the desktop app a native hook reports the hold key even while Flux is in the
// background, and mutes or unmutes the native voice engine itself. It runs only while in
// voice with a hold key bound.
let globalHookActive = false;

async function startGlobalHook(keyCode: string, action: HoldAction) {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("start_global_key_listen", { keyCode, action });
    globalHookActive = true;
  } catch {
    globalHookActive = false;
  }
}

async function stopGlobalHook() {
  if (!globalHookActive) return;
  globalHookActive = false;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("stop_global_key_listen").catch(() => {});
}

const inVoice = () => !!useVoiceStore.getState().connectedChannelId;

function syncGlobalHook() {
  if (!isTauri) return;
  const kb = holdKeybind();
  if (inVoice() && kb) startGlobalHook(kb.key, kb.action);
  else stopGlobalHook();
}

/** Starts handling keybinds on the window; returns the cleanup. */
export function listenForKeybinds(): () => void {
  // Codes held down for a hold action, released on key-up or when the window loses focus.
  const held = new Set<string>();
  // The action the global hook's key-down started, so its key-up undoes the same one.
  let globalHold: HoldAction | null = null;
  let disposed = false;
  let unlistenGlobal: (() => void)[] = [];

  if (isTauri) {
    import("@tauri-apps/api/event").then(async ({ listen }) => {
      const unlisten = await Promise.all([
        listen("global-key-down", () => {
          const kb = holdKeybind();
          if (!kb || !inVoice()) return;
          globalHold = kb.action;
          hold(kb.action, true);
        }),
        listen("global-key-up", () => {
          const action = globalHold;
          globalHold = null;
          if (action && inVoice()) hold(action, false);
        }),
      ]);
      if (disposed) {
        unlisten.forEach((stop) => stop());
        return;
      }
      unlistenGlobal = unlisten;
      syncGlobalHook();
    });
  }

  let prevChannel = useVoiceStore.getState().connectedChannelId;
  const unsubVoice = useVoiceStore.subscribe(({ connectedChannelId }) => {
    if (connectedChannelId === prevChannel) return;
    prevChannel = connectedChannelId;
    if (!connectedChannelId) {
      held.clear();
      globalHold = null;
    }
    syncGlobalHook();
  });

  let prevKeybinds = useKeybindsStore.getState().keybinds;
  const unsubKeybinds = useKeybindsStore.subscribe(({ keybinds }) => {
    if (keybinds === prevKeybinds) return;
    prevKeybinds = keybinds;
    held.clear();
    globalHold = null;
    syncGlobalHook();
  });

  /** While Settings is recording a keybind, the next key or button becomes it. */
  function capture(e: Event, code: string, label: string) {
    const { recording, setKeybind, stopRecording } = useKeybindsStore.getState();
    if (!recording) return false;
    e.preventDefault();
    e.stopPropagation();
    if (code === "Escape") stopRecording();
    else setKeybind(recording, code, label);
    return true;
  }

  /** Runs the keybinds bound to `code`; returns whether any matched. */
  function press(code: string) {
    if (!inVoice()) return false;
    let matched = false;
    for (const kb of useKeybindsStore.getState().keybinds) {
      if (kb.key !== code) continue;
      // The global hook already reports hold keys, focused or not.
      if (isHoldAction(kb.action) && globalHookActive) continue;
      matched = true;
      if (isHoldAction(kb.action)) {
        held.add(code);
        hold(kb.action, true);
      } else if (kb.action === "toggle-mute") {
        useVoiceStore.getState().toggleMute();
      } else {
        useVoiceStore.getState().toggleDeafen();
      }
    }
    return matched;
  }

  function release(codes: string[]) {
    if (!inVoice()) return;
    for (const kb of useKeybindsStore.getState().keybinds) {
      if (kb.key && codes.includes(kb.key) && isHoldAction(kb.action)) hold(kb.action, false);
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (capture(e, e.code, keyLabel(e))) return;
    if (isTextInput(e.target) || e.repeat) return;
    if (press(e.code)) e.preventDefault();
  }

  function onMouseDown(e: MouseEvent) {
    const code = mouseCode(e.button);
    if (capture(e, code, mouseLabel(e.button))) return;
    if (press(code)) e.preventDefault();
  }

  function onRelease(code: string) {
    if (useKeybindsStore.getState().recording || !held.delete(code)) return;
    release([code]);
  }
  const onKeyUp = (e: KeyboardEvent) => onRelease(e.code);
  const onMouseUp = (e: MouseEvent) => onRelease(mouseCode(e.button));

  // A right-click keybind shouldn't also open the context menu.
  function onContextMenu(e: MouseEvent) {
    if (useKeybindsStore.getState().keybinds.some((kb) => kb.key === mouseCode(2))) e.preventDefault();
  }

  // Keys let go of outside the window never send key-up. The global hook sees them, though.
  function onBlur() {
    if (globalHookActive) return;
    const codes = [...held];
    held.clear();
    if (codes.length > 0) release(codes);
  }

  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("mousedown", onMouseDown, true);
  window.addEventListener("mouseup", onMouseUp, true);
  window.addEventListener("contextmenu", onContextMenu, true);
  window.addEventListener("blur", onBlur);

  return () => {
    disposed = true;
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("mouseup", onMouseUp, true);
    window.removeEventListener("contextmenu", onContextMenu, true);
    window.removeEventListener("blur", onBlur);
    unlistenGlobal.forEach((stop) => stop());
    unsubVoice();
    unsubKeybinds();
    stopGlobalHook();
  };
}

/** Push-to-talk, push-to-mute, mute and deafen keybinds, plus recording new ones from Settings. */
export function useKeybindListener() {
  useEffect(listenForKeybinds, []);
}
