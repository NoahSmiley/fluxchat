import { useKeybindsStore } from "@/stores/keybinds.js";

export const isTauri = "__TAURI_INTERNALS__" in window;

export function isTextInput(el: EventTarget | null): boolean {
  return el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
}

/** "KeyV" → "V", "Digit1" → "1"; other codes ("Space", "F1") read fine as they are. */
export function formatKeyLabel(e: KeyboardEvent): string {
  return e.code.replace(/^(Key|Digit)/, "");
}

/** Gamer numbering: right click is "Mouse 2", middle click "Mouse 3". */
const MOUSE_LABELS: Record<number, string> = {
  0: "Mouse 1",
  1: "Mouse 3",
  2: "Mouse 2",
  3: "Mouse 4",
  4: "Mouse 5",
};

export function mouseCode(button: number): string {
  return `Mouse${button}`;
}

export function mouseLabel(button: number): string {
  return MOUSE_LABELS[button] ?? `Mouse ${button + 1}`;
}

/** The bound push-to-talk or push-to-mute keybind, if any. */
export function getHoldKeybind() {
  const { keybinds } = useKeybindsStore.getState();
  return keybinds.find(
    (kb) =>
      (kb.action === "push-to-talk" || kb.action === "push-to-mute") &&
      kb.key !== null
  );
}

let globalHookActive = false;

export function isGlobalHookActive(): boolean {
  return globalHookActive;
}

export async function startGlobalHook(keyCode: string) {
  if (!isTauri) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("start_global_key_listen", { keyCode });
    globalHookActive = true;
  } catch {
    globalHookActive = false;
  }
}

export async function stopGlobalHook() {
  if (!isTauri || !globalHookActive) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("stop_global_key_listen");
  } catch { /* the hook is gone either way */ }
  globalHookActive = false;
}
