import { useEffect } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { dbg } from "@/lib/debug.js";
import { checkGlobalKeyAccess } from "@/lib/globalKeyAccess.js";
import { isMac } from "@/components/ui/shortcut.js";
import { useKeybindsStore, type KeybindAction, type KeybindEntry } from "@/stores/keybinds.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import type { HoldKey } from "@/stores/voice/types.js";

type HoldAction = "push-to-talk" | "push-to-mute";
type ToggleAction = Exclude<KeybindAction, HoldAction>;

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

/** A keybind the global hook watches: its key or button, and the keybind. */
interface GlobalBinding {
  keyCode: string;
  action: KeybindAction;
}

/**
 * The keybinds the global hook watches: the holds in force, then the toggles. As in the window, a
 * key bound to both holds is push to talk's, and a toggle on a hold's key is left to the hold.
 */
function globalBindings(keybinds = useKeybindsStore.getState().keybinds): GlobalBinding[] {
  const bindings: GlobalBinding[] = [];
  const holdKeys = new Set<string>();
  for (const kb of activeHolds(keybinds)) {
    if (holdKeys.has(kb.key)) continue;
    holdKeys.add(kb.key);
    bindings.push({ keyCode: kb.key, action: kb.action });
  }
  for (const kb of keybinds) {
    if (isHoldAction(kb.action) || !kb.key || holdKeys.has(kb.key)) continue;
    bindings.push({ keyCode: kb.key, action: kb.action });
  }
  return bindings;
}

/**
 * The first hold keybind in force, push to talk first: binding or moving it is the one time Flux
 * asks macOS for Input Monitoring.
 */
const hookedHold = (keybinds?: KeybindEntry[]) => activeHolds(keybinds)[0];

// A native hook (Windows) or event tap (macOS) hears the keybinds while Flux is in the background,
// all four at once, as Discord does. A hold it applies itself, moving the engine's gate in the
// shell with no round trip through this page; a toggle it reports, and this page toggles. It runs
// only while in voice with a keybind set. The window's own key events keep working beside it
// (holds move a layer of the gate of their own), so a hook that never hears the key on someone's
// computer leaves the key working while Flux is in front.
/** A start was asked of the shell since the last stop, so a stop goes to it too. */
let globalHookStarted = false;
/**
 * The channel the hook reports presses on: this page's own, handed to the shell when the hook
 * starts. Not an app event: any page or frame allowed to emit events could fake one (see
 * src-tauri/src/hold_channel.rs). Messages on an earlier channel are ignored.
 */
let globalKeys: Channel<GlobalKey> | null = null;

/** What the shell reports: a hold's input down or up, or a toggle's press (`down` true). */
interface GlobalKey {
  action: KeybindAction;
  down: boolean;
}

const TOGGLES: ReadonlySet<string> = new Set<ToggleAction>(["toggle-mute", "toggle-deafen"]);

/** A report from the hook, as the shell sends it. */
function onGlobalKey(message: GlobalKey) {
  if (typeof message?.down !== "boolean") return;
  const { action, down } = message;
  if (isHoldAction(action)) {
    // The shell has moved the engine's gate already: the page only shows the hold.
    dbg("keys", `The global hook heard ${action} ${down ? "down" : "up"}`);
    useVoiceStore.getState().globalHold(holdKeyOf(action), down);
  } else if (TOGGLES.has(action) && down) {
    hookToggle(action);
  }
}

/** Every hold the hook reported is over: it stopped, or watches other keys now and lets go of its holds. */
function clearGlobalHolds() {
  const { globalHold } = useVoiceStore.getState();
  globalHold("talk", false);
  globalHold("mute", false);
}

async function startGlobalHook(bindings: GlobalBinding[]) {
  const channel = new Channel<GlobalKey>();
  channel.onmessage = (message) => {
    if (globalKeys === channel) onGlobalKey(message);
  };
  globalKeys = channel;
  globalHookStarted = true;
  clearGlobalHolds();
  const named = bindings.map((b) => `${b.keyCode} (${b.action})`).join(", ");
  try {
    await invoke("start_global_key_listen", { bindings, onKey: channel });
    dbg("keys", `Global hook started for ${named}`);
  } catch (e) {
    // The shell still reads the keys' state where it can (Windows); this window's own events
    // serve while Flux is in front. The next sync tries again.
    if (globalKeys === channel) watching = "";
    dbg("keys", `Global hook for ${named} didn't start`, e);
    // On macOS that is Input Monitoring missing, which Settings then says.
    void checkGlobalKeyAccess(false);
  }
}

async function stopGlobalHook() {
  globalKeys = null;
  if (!globalHookStarted) return;
  globalHookStarted = false;
  clearGlobalHolds();
  dbg("keys", "Global hook stopped");
  await invoke("stop_global_key_listen").catch(() => {});
}

const inVoice = () => !!useVoiceStore.getState().connectedChannelId;

/** The bindings the hook was last started for, so an unchanged set doesn't restart it. */
let watching = "";

function syncGlobalHook() {
  const bindings = globalBindings();
  // On macOS without Input Monitoring the hook can't start: the window's own key events serve.
  const allowed = useKeybindsStore.getState().inputMonitoring !== false;
  if (inVoice() && bindings.length > 0 && allowed) {
    const set = JSON.stringify(bindings);
    if (set === watching && globalKeys) return;
    watching = set;
    void startGlobalHook(bindings);
  } else {
    watching = "";
    void stopGlobalHook();
  }
}

// ---- Toggles ----

/**
 * One press heard twice, by the hook and by the window (the click or key that brings Flux to the
 * front, heard by the hook just before the window has the focus): within this long, one toggle.
 */
const SAME_PRESS_MS = 300;
const lastToggle = new Map<ToggleAction, { by: "hook" | "window"; at: number }>();

/**
 * Runs a toggle keybind as its button does (its sound, the engine, what the others see), unless
 * this is the other report of a press just toggled.
 */
function runToggle(action: ToggleAction, by: "hook" | "window") {
  const now = performance.now();
  const last = lastToggle.get(action);
  if (last && last.by !== by && now - last.at < SAME_PRESS_MS) return;
  lastToggle.set(action, { by, at: now });
  if (action === "toggle-mute") useVoiceStore.getState().toggleMute();
  else useVoiceStore.getState().toggleDeafen();
}

/**
 * A toggle's press the hook heard. While Flux is in front its own key events toggle (a text field
 * types the key instead), so the hook's report of the same press is no second toggle.
 */
function hookToggle(action: ToggleAction) {
  if (!inVoice() || document.hasFocus()) return;
  dbg("keys", `The global hook heard ${action}`);
  runToggle(action, "hook");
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

  lastToggle.clear();
  // macOS: whether the hook may hear the keys in other apps, first. Only a look: Flux asks when
  // push-to-talk is turned on, not as it starts.
  if (globalBindings().length > 0) void checkGlobalKeyAccess(false).then(syncGlobalHook);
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
    if (useKeybindsStore.getState().inputMonitoring !== false || globalBindings().length === 0) return;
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

  /**
   * Runs the toggle keybinds bound to `code`, unless the hook just ran it for this press; returns
   * whether any matched.
   */
  function toggle(code: string) {
    let matched = false;
    for (const kb of useKeybindsStore.getState().keybinds) {
      if (kb.key !== code || isHoldAction(kb.action)) continue;
      matched = true;
      runToggle(kb.action, "window");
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
