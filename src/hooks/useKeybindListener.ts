import { useEffect } from "react";
import { useKeybindsStore, type KeybindAction } from "@/stores/keybinds.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import {
  isTauri,
  isTextInput,
  formatKeyLabel,
  mouseCode,
  mouseLabel,
  getHoldKeybind,
  isGlobalHookActive,
  startGlobalHook,
  stopGlobalHook,
} from "./keybind-config.js";

type HoldAction = "push-to-talk" | "push-to-mute";

const isHoldAction = (action: KeybindAction): action is HoldAction =>
  action === "push-to-talk" || action === "push-to-mute";

function press(action: KeybindAction) {
  const voice = useVoiceStore.getState();
  switch (action) {
    case "push-to-talk": voice.setMuted(false, true); break;
    case "push-to-mute": voice.setMuted(true, true); break;
    case "toggle-mute": voice.toggleMute(); break;
    case "toggle-deafen": voice.toggleDeafen(); break;
  }
}

function release(action: KeybindAction) {
  if (action === "push-to-talk") useVoiceStore.getState().setMuted(true, true);
  else if (action === "push-to-mute") useVoiceStore.getState().setMuted(false, true);
}

const inVoice = () => useVoiceStore.getState().room !== null;

/** Start the OS-wide hook for the hold keybind while in voice (desktop only), stop it otherwise. */
function syncGlobalHook() {
  const holdKey = getHoldKeybind()?.key;
  if (inVoice() && holdKey) startGlobalHook(holdKey);
  else stopGlobalHook();
}

/**
 * Voice keybinds: push-to-talk/-mute while held, mute/deafen toggles, keyboard or mouse buttons.
 * On desktop the hold keybind also works while the window is unfocused, through a global hook;
 * while that hook runs, the window-level listeners leave hold keybinds to it.
 */
export function useKeybindListener() {
  useEffect(() => {
    const heldCodes = new Set<string>();
    let globalHoldAction: HoldAction | null = null;
    let disposed = false;
    const unlisteners: (() => void)[] = [];

    function resetHolds() {
      heldCodes.clear();
      globalHoldAction = null;
    }

    function handleDown(code: string, event: Event) {
      if (!inVoice()) return;
      for (const { action, key } of useKeybindsStore.getState().keybinds) {
        if (key !== code || (isHoldAction(action) && isGlobalHookActive())) continue;
        event.preventDefault();
        if (isHoldAction(action)) heldCodes.add(code);
        press(action);
      }
    }

    function handleUp(code: string) {
      if (useKeybindsStore.getState().recording || !heldCodes.delete(code) || !inVoice()) return;
      for (const { action, key } of useKeybindsStore.getState().keybinds) {
        if (key === code) release(action);
      }
    }

    function onKeyDown(e: KeyboardEvent) {
      const { recording, setKeybind, stopRecording } = useKeybindsStore.getState();
      if (recording) {
        e.preventDefault();
        e.stopPropagation();
        if (e.code === "Escape") stopRecording();
        else setKeybind(recording, e.code, formatKeyLabel(e));
        return;
      }
      if (isTextInput(e.target) || e.repeat) return;
      handleDown(e.code, e);
    }

    function onMouseDown(e: MouseEvent) {
      const { recording, setKeybind } = useKeybindsStore.getState();
      if (recording) {
        e.preventDefault();
        e.stopPropagation();
        setKeybind(recording, mouseCode(e.button), mouseLabel(e.button));
        return;
      }
      handleDown(mouseCode(e.button), e);
    }

    const onKeyUp = (e: KeyboardEvent) => handleUp(e.code);
    const onMouseUp = (e: MouseEvent) => handleUp(mouseCode(e.button));

    function onContextMenu(e: MouseEvent) {
      if (useKeybindsStore.getState().keybinds.some((kb) => kb.key === mouseCode(2))) e.preventDefault();
    }

    // Without the global hook a held key's release is lost when focus leaves; release it now.
    function onBlur() {
      if (isGlobalHookActive() || heldCodes.size === 0) return;
      const released = new Set(heldCodes);
      heldCodes.clear();
      if (!inVoice()) return;
      for (const { action, key } of useKeybindsStore.getState().keybinds) {
        if (key && released.has(key)) release(action);
      }
    }

    if (isTauri) {
      void (async () => {
        const { listen } = await import("@tauri-apps/api/event");
        const subscriptions = await Promise.all([
          listen("global-key-down", () => {
            const keybind = getHoldKeybind();
            if (!inVoice() || !keybind || !isHoldAction(keybind.action)) return;
            // Release must undo the same action even if the keybinds change meanwhile.
            globalHoldAction = keybind.action;
            press(keybind.action);
          }),
          listen("global-key-up", () => {
            const action = globalHoldAction;
            globalHoldAction = null;
            if (action && inVoice()) release(action);
          }),
        ]);
        if (disposed) subscriptions.forEach((unlisten) => unlisten());
        else unlisteners.push(...subscriptions);
      })();
    }
    syncGlobalHook();

    let previousRoom = useVoiceStore.getState().room;
    const unsubscribeVoice = useVoiceStore.subscribe((state) => {
      if (state.room === previousRoom) return;
      previousRoom = state.room;
      if (!state.room) resetHolds();
      syncGlobalHook();
    });
    let previousKeybinds = useKeybindsStore.getState().keybinds;
    const unsubscribeKeybinds = useKeybindsStore.subscribe((state) => {
      if (state.keybinds === previousKeybinds) return;
      previousKeybinds = state.keybinds;
      resetHolds();
      syncGlobalHook();
    });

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
      unlisteners.forEach((unlisten) => unlisten());
      unsubscribeVoice();
      unsubscribeKeybinds();
      stopGlobalHook();
    };
  }, []);
}
