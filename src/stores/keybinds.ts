import { create } from "zustand";
import { persist } from "zustand/middleware";

export type KeybindAction =
  | "push-to-talk"
  | "push-to-mute"
  | "toggle-mute"
  | "toggle-deafen";

export interface KeybindEntry {
  action: KeybindAction;
  /** KeyboardEvent.code value, e.g. "KeyV", "Space", "F1" */
  key: string | null;
  /** Human-readable label for display, e.g. "V", "Space", "F1" */
  label: string | null;
}

interface KeybindsState {
  keybinds: KeybindEntry[];
  /** Which action is currently being recorded (user clicked "Set Keybind") */
  recording: KeybindAction | null;
  /**
   * macOS: whether Flux may hear the push-to-talk key while another app is in front (Input
   * Monitoring); null until checked, and on Windows, whose hook needs nothing.
   */
  inputMonitoring: boolean | null;

  setKeybind: (action: KeybindAction, key: string, label: string) => void;
  clearKeybind: (action: KeybindAction) => void;
  startRecording: (action: KeybindAction) => void;
  stopRecording: () => void;
}

const ACTIONS: KeybindAction[] = ["push-to-talk", "push-to-mute", "toggle-mute", "toggle-deafen"];

export const useKeybindsStore = create<KeybindsState>()(
  persist(
    (set) => ({
      keybinds: ACTIONS.map((action) => ({ action, key: null, label: null })),
      recording: null,
      inputMonitoring: null,

      setKeybind: (action, key, label) => set((state) => ({
        keybinds: state.keybinds.map((kb) => (kb.action === action ? { ...kb, key, label } : kb)),
        recording: null,
      })),
      clearKeybind: (action) => set((state) => ({
        keybinds: state.keybinds.map((kb) => (kb.action === action ? { ...kb, key: null, label: null } : kb)),
      })),

      startRecording: (action) => set({ recording: action }),
      stopRecording: () => set({ recording: null }),
    }),
    {
      name: "flux-keybinds",
      partialize: (state) => ({ keybinds: state.keybinds }),
    }
  )
);

/** With push-to-talk bound, the mic idles muted and voice gating stands down. */
export function hasPushToTalk(): boolean {
  return useKeybindsStore.getState().keybinds.some((kb) => kb.action === "push-to-talk" && kb.key !== null);
}
