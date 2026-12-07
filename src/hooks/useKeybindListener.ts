import { useEffect } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { checkGlobalKeyAccess } from "@/lib/globalKeyAccess.js";
import { useKeybindsStore, type KeybindAction, type KeybindEntry } from "@/stores/keybinds.js";
import { useVoiceStore } from "@/stores/voice/index.js";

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

function holdKeybind(keybinds = useKeybindsStore.getState().keybinds) {
  return keybinds.find(
    (kb): kb is KeybindEntry & { action: HoldAction; key: string } => isHoldAction(kb.action) && !!kb.key,
  );
}

// A native hook reports the hold key even while Flux is in the background, and mutes or
// unmutes the native voice engine itself. It runs only while in voice with a hold key bound.
let globalHookActive = false;
/**
 * The channel the hook reports presses on: this page's own, handed to the shell when the hook
 * starts. Not an app event: any page or frame allowed to emit events could fake one and open the
 * microphone (src-tauri/src/hold_channel.rs). Messages on an earlier channel are ignored.
 */
let globalKeys: Channel<{ down: boolean }> | null = null;

async function startGlobalHook(keyCode: string, action: HoldAction, onKey: (down: boolean) => void) {
  const channel = new Channel<{ down: boolean }>();
  channel.onmessage = (message) => {
    if (globalKeys === channel && typeof message?.down === "boolean") onKey(message.down);
  };
  globalKeys = channel;
  try {
    await invoke("start_global_key_listen", { keyCode, action, onKey: channel });
    globalHookActive = true;
  } catch {
    globalHookActive = false;
    // On macOS that is Input Monitoring missing, which Settings then says.
    void checkGlobalKeyAccess(false);
  }
}

async function stopGlobalHook() {
  globalKeys = null;
  if (!globalHookActive) return;
  globalHookActive = false;
  await invoke("stop_global_key_listen").catch(() => {});
}

const inVoice = () => !!useVoiceStore.getState().connectedChannelId;

function syncGlobalHook(onKey: (down: boolean) => void) {
  const kb = holdKeybind();
  // On macOS without Input Monitoring the hook can't start: the window's own key events serve.
  const allowed = useKeybindsStore.getState().inputMonitoring !== false;
  if (inVoice() && kb && allowed) startGlobalHook(kb.key, kb.action, onKey);
  else stopGlobalHook();
}

/** Starts handling keybinds on the window; returns the cleanup. */
export function listenForKeybinds(): () => void {
  // Codes held down for a hold action, released on key-up or when the window loses focus.
  const held = new Set<string>();
  // The action the global hook's key-down started, so its key-up undoes the same one.
  let globalHold: HoldAction | null = null;

  /** The global hook's report of the bound key or button going down or up. */
  function onGlobalKey(down: boolean) {
    if (down) {
      const kb = holdKeybind();
      if (!kb || !inVoice()) return;
      globalHold = kb.action;
      hold(kb.action, true);
    } else {
      const action = globalHold;
      globalHold = null;
      if (action && inVoice()) hold(action, false);
    }
  }
  // macOS: whether the hook may hear the key in other apps, first. Only a look: Flux asks when
  // push-to-talk is turned on, not as it starts.
  if (holdKeybind()) void checkGlobalKeyAccess(false).then(() => syncGlobalHook(onGlobalKey));
  else syncGlobalHook(onGlobalKey);

  let prevChannel = useVoiceStore.getState().connectedChannelId;
  const unsubVoice = useVoiceStore.subscribe(({ connectedChannelId }) => {
    if (connectedChannelId === prevChannel) return;
    prevChannel = connectedChannelId;
    if (!connectedChannelId) {
      held.clear();
      globalHold = null;
    }
    syncGlobalHook(onGlobalKey);
  });

  let prevKeybinds = useKeybindsStore.getState().keybinds;
  const unsubKeybinds = useKeybindsStore.subscribe(({ keybinds }) => {
    if (keybinds === prevKeybinds) return;
    const before = holdKeybind(prevKeybinds);
    const after = holdKeybind(keybinds);
    prevKeybinds = keybinds;
    held.clear();
    globalHold = null;
    if (after && (after.key !== before?.key || after.action !== before?.action)) {
      // Push-to-talk turned on, or moved: the one time Flux asks macOS for Input Monitoring.
      void checkGlobalKeyAccess(true).then(() => syncGlobalHook(onGlobalKey));
    } else {
      syncGlobalHook(onGlobalKey);
    }
  });

  // Back from System Settings, Input Monitoring may be on: then the hook starts (macOS).
  function onFocus() {
    if (useKeybindsStore.getState().inputMonitoring !== false || !holdKeybind()) return;
    void checkGlobalKeyAccess(false).then((granted) => {
      if (granted) syncGlobalHook(onGlobalKey);
    });
  }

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
  window.addEventListener("focus", onFocus);

  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("mouseup", onMouseUp, true);
    window.removeEventListener("contextmenu", onContextMenu, true);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("focus", onFocus);
    unsubVoice();
    unsubKeybinds();
    stopGlobalHook();
  };
}

/** Push-to-talk, push-to-mute, mute and deafen keybinds, plus recording new ones from Settings. */
export function useKeybindListener() {
  useEffect(listenForKeybinds, []);
}
