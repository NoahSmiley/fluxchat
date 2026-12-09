import { useEffect } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { dbg } from "@/lib/debug.js";
import { checkGlobalKeyAccess } from "@/lib/globalKeyAccess.js";
import { isMac } from "@/components/ui/shortcut.js";
import { useKeybindsStore, type KeybindAction, type KeybindEntry } from "@/stores/keybinds.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import type { HoldKey } from "@/stores/voice/types.js";

type HoldAction = "push-to-talk" | "push-to-mute";

const isHoldAction = (action: KeybindAction): action is HoldAction =>
  action === "push-to-talk" || action === "push-to-mute";

const holdKeyOf = (action: HoldAction): HoldKey => (action === "push-to-talk" ? "talk" : "mute");

const isTextInput = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);

/** Keys a recording waits on: pressed with another key, that key is what's bound. */
const MODIFIERS = new Set(["ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight"]);

/** How a key is named in Settings: what is printed on a US keyboard, or the key's name. */
const KEY_NAMES: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  IntlBackslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  ShiftLeft: "Left Shift",
  ShiftRight: "Right Shift",
  ControlLeft: "Left Ctrl",
  ControlRight: "Right Ctrl",
  AltLeft: isMac ? "Left Option" : "Left Alt",
  AltRight: isMac ? "Right Option" : "Right Alt",
  MetaLeft: isMac ? "Left Command" : "Left Windows",
  MetaRight: isMac ? "Right Command" : "Right Windows",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

function keyLabel(e: KeyboardEvent): string {
  if (e.code.startsWith("Key")) return e.code.slice(3);
  if (e.code.startsWith("Digit")) return e.code.slice(5);
  if (e.code.startsWith("Numpad")) return `Numpad ${e.code.slice(6)}`;
  return KEY_NAMES[e.code] ?? e.code;
}

const mouseCode = (button: number) => `Mouse${button}`;

// Gamers call right click "Mouse 2" and middle click "Mouse 3".
const MOUSE_LABELS: Record<number, string> = { 0: "Mouse 1", 1: "Mouse 3", 2: "Mouse 2", 3: "Mouse 4", 4: "Mouse 5" };
const mouseLabel = (button: number) => MOUSE_LABELS[button] ?? `Mouse ${button + 1}`;

/** Why a key or button pressed while recording can't be bound, or null when it can. */
function unbindable(code: string, mouseButton?: number): string | null {
  if (mouseButton !== undefined && mouseButton > 4) {
    return "Windows and macOS tell apps about five mouse buttons only. Set your mouse's software to send a key for this button, then press it here.";
  }
  if (!code || code === "Unidentified") {
    return "Flux can't tell which key that is. If your keyboard or mouse software sends it, set it to send an ordinary key, then press it here.";
  }
  return null;
}

/**
 * The hold keybinds in force: push to talk while its switch is on (its key is kept while it's off
 * and does nothing then), push to mute whenever it's bound.
 */
function activeHolds(keybinds = useKeybindsStore.getState().keybinds) {
  const pushToTalk = useVoiceStore.getState().audioSettings.pushToTalk;
  return keybinds.filter((kb): kb is KeybindEntry & { action: HoldAction; key: string } =>
    isHoldAction(kb.action) && !!kb.key && (kb.action !== "push-to-talk" || pushToTalk));
}

/** The one the global hook watches: push to talk first. */
const hookedHold = (keybinds?: KeybindEntry[]) => activeHolds(keybinds)[0];

// A native hook (Windows) or event tap (macOS) hears the hold key while Flux is in the background
// and moves the engine's gate itself, in the shell, with no round trip through this page. It runs
// only while in voice with a hold key in force. The window's own key events keep working beside it
// (they move a layer of the gate of their own), so a hook that never hears the key on someone's
// computer leaves the key working while Flux is in front.
let globalHookActive = false;
/**
 * The channel the hook reports presses on: this page's own, handed to the shell when the hook
 * starts. Not an app event: any page or frame allowed to emit events could fake one (see
 * src-tauri/src/hold_channel.rs). The shell has already applied each press it reports, so the
 * page only logs them. Messages on an earlier channel are ignored.
 */
let globalKeys: Channel<{ down: boolean }> | null = null;

async function startGlobalHook(keyCode: string, action: HoldAction) {
  const channel = new Channel<{ down: boolean }>();
  channel.onmessage = (message) => {
    if (globalKeys === channel && typeof message?.down === "boolean") {
      dbg("keys", `The global hook heard ${keyCode} ${message.down ? "down" : "up"}`);
    }
  };
  globalKeys = channel;
  try {
    await invoke("start_global_key_listen", { keyCode, action, onKey: channel });
    globalHookActive = true;
    dbg("keys", `Global hook started for ${keyCode} (${action})`);
  } catch (e) {
    // The shell still reads the key's state where it can (Windows); this window's own events
    // serve while Flux is in front.
    globalHookActive = false;
    dbg("keys", `Global hook for ${keyCode} didn't start`, e);
    // On macOS that is Input Monitoring missing, which Settings then says.
    void checkGlobalKeyAccess(false);
  }
}

async function stopGlobalHook() {
  globalKeys = null;
  if (!globalHookActive) return;
  globalHookActive = false;
  dbg("keys", "Global hook stopped");
  await invoke("stop_global_key_listen").catch(() => {});
}

const inVoice = () => !!useVoiceStore.getState().connectedChannelId;

function syncGlobalHook() {
  const kb = hookedHold();
  // On macOS without Input Monitoring the hook can't start: the window's own key events serve.
  const allowed = useKeybindsStore.getState().inputMonitoring !== false;
  if (inVoice() && kb && allowed) void startGlobalHook(kb.key, kb.action);
  else void stopGlobalHook();
}

/** Starts handling keybinds on the window; returns the cleanup. */
export function listenForKeybinds(): () => void {
  // Codes held down for a hold action in this window, released on key-up or when it loses focus.
  const held = new Map<string, HoldAction>();
  // A modifier pressed while recording: bound on its own release unless a key comes with it.
  let pendingModifier: { code: string; label: string } | null = null;

  function releaseAll() {
    const holds = [...held.values()];
    held.clear();
    for (const action of new Set(holds)) hold(action, false);
  }

  function hold(action: HoldAction, down: boolean) {
    useVoiceStore.getState().holdKey(holdKeyOf(action), down);
  }

  // macOS: whether the hook may hear the key in other apps, first. Only a look: Flux asks when
  // push-to-talk is turned on, not as it starts.
  if (hookedHold()) void checkGlobalKeyAccess(false).then(syncGlobalHook);
  else syncGlobalHook();

  let prevChannel = useVoiceStore.getState().connectedChannelId;
  let prevPushToTalk = useVoiceStore.getState().audioSettings.pushToTalk;
  const unsubVoice = useVoiceStore.subscribe(({ connectedChannelId, audioSettings }) => {
    const channelChanged = connectedChannelId !== prevChannel;
    const switched = audioSettings.pushToTalk !== prevPushToTalk;
    if (!channelChanged && !switched) return;
    prevChannel = connectedChannelId;
    prevPushToTalk = audioSettings.pushToTalk;
    if (!connectedChannelId) held.clear();
    else if (switched) releaseAll();
    syncGlobalHook();
  });

  let prevKeybinds = useKeybindsStore.getState().keybinds;
  const unsubKeybinds = useKeybindsStore.subscribe(({ keybinds }) => {
    if (keybinds === prevKeybinds) return;
    const before = hookedHold(prevKeybinds);
    const after = hookedHold(keybinds);
    prevKeybinds = keybinds;
    releaseAll();
    if (after && (after.key !== before?.key || after.action !== before?.action)) {
      // Push-to-talk turned on, or moved: the one time Flux asks macOS for Input Monitoring.
      void checkGlobalKeyAccess(true).then(syncGlobalHook);
    } else {
      syncGlobalHook();
    }
  });

  // Back from System Settings, Input Monitoring may be on: then the hook starts (macOS).
  function onFocus() {
    if (useKeybindsStore.getState().inputMonitoring !== false || !hookedHold()) return;
    void checkGlobalKeyAccess(false).then((granted) => {
      if (granted) syncGlobalHook();
    });
  }

  /** While Settings is recording a keybind, the next key or button becomes it. */
  function capture(e: Event, code: string, label: string, mouseButton?: number) {
    const { recording, setKeybind, stopRecording } = useKeybindsStore.getState();
    if (!recording) {
      pendingModifier = null;
      return false;
    }
    e.preventDefault();
    e.stopPropagation();
    if (code === "Escape") {
      pendingModifier = null;
      stopRecording();
      return true;
    }
    const problem = unbindable(code, mouseButton);
    if (problem) {
      dbg("keys", `Can't bind ${code || "an unnamed key"}`, { mouseButton });
      useKeybindsStore.setState({ recordingError: problem });
    } else if (MODIFIERS.has(code)) {
      // Shift pressed to type ~ is the start of `, not the key itself.
      pendingModifier ??= { code, label };
    } else {
      pendingModifier = null;
      dbg("keys", `Bound ${code} to ${recording}`);
      setKeybind(recording, code, label);
    }
    return true;
  }

  /** A modifier let go of while recording, with no key pressed meanwhile, is the key. */
  function captureRelease(e: Event, code: string) {
    const { recording, setKeybind } = useKeybindsStore.getState();
    if (!recording || pendingModifier?.code !== code) return false;
    e.preventDefault();
    e.stopPropagation();
    dbg("keys", `Bound ${code} to ${recording}`);
    setKeybind(recording, pendingModifier.code, pendingModifier.label);
    pendingModifier = null;
    return true;
  }

  /** The hold keybind in force for `code`, if any. */
  const holdFor = (code: string) => activeHolds().find((kb) => kb.key === code);

  /** Runs the toggle keybinds bound to `code`; returns whether any matched. */
  function toggle(code: string) {
    let matched = false;
    for (const kb of useKeybindsStore.getState().keybinds) {
      if (kb.key !== code || isHoldAction(kb.action)) continue;
      matched = true;
      if (kb.action === "toggle-mute") useVoiceStore.getState().toggleMute();
      else useVoiceStore.getState().toggleDeafen();
    }
    return matched;
  }

  /**
   * The hold key goes down: in a text field too (the composer usually has the focus), where it
   * doesn't type, as in Discord. Repeats only keep it from typing.
   */
  function pressHold(e: Event, code: string, repeat: boolean) {
    const kb = holdFor(code);
    if (!kb) return false;
    e.preventDefault();
    if (!repeat && !held.has(code)) {
      held.set(code, kb.action);
      hold(kb.action, true);
    }
    return true;
  }

  function onKeyDown(e: KeyboardEvent) {
    if (capture(e, e.code, keyLabel(e))) return;
    if (!inVoice()) return;
    if (pressHold(e, e.code, e.repeat)) return;
    if (isTextInput(e.target) || e.repeat) return;
    if (toggle(e.code)) e.preventDefault();
  }

  function onMouseDown(e: MouseEvent) {
    const code = mouseCode(e.button);
    if (capture(e, code, mouseLabel(e.button), e.button)) return;
    if (!inVoice()) return;
    if (pressHold(e, code, false)) return;
    if (toggle(code)) e.preventDefault();
  }

  function onRelease(code: string) {
    const action = held.get(code);
    if (!action) return;
    held.delete(code);
    hold(action, false);
  }
  const onKeyUp = (e: KeyboardEvent) => {
    if (captureRelease(e, e.code)) return;
    onRelease(e.code);
  };
  const onMouseUp = (e: MouseEvent) => onRelease(mouseCode(e.button));

  // A right-click keybind shouldn't also open the context menu.
  function onContextMenu(e: MouseEvent) {
    if (useKeybindsStore.getState().keybinds.some((kb) => kb.key === mouseCode(2))) e.preventDefault();
  }

  // Keys let go of outside the window never send key-up: this window's holds end with its focus.
  // The global hook keeps its own.
  function onBlur() {
    pendingModifier = null;
    releaseAll();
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
    releaseAll();
    unsubVoice();
    unsubKeybinds();
    void stopGlobalHook();
  };
}

/** Push-to-talk, push-to-mute, mute and deafen keybinds, plus recording new ones from Settings. */
export function useKeybindListener() {
  useEffect(listenForKeybinds, []);
}
