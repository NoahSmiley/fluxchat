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
  /** Why the last key or button pressed while recording can't be used; recording goes on. */
  recordingError: string | null;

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
      recordingError: null,

      setKeybind: (action, key, label) => set((state) => ({
        keybinds: state.keybinds.map((kb) => (kb.action === action ? { ...kb, key, label } : kb)),
        recording: null,
        recordingError: null,
      })),
      clearKeybind: (action) => set((state) => ({
        keybinds: state.keybinds.map((kb) => (kb.action === action ? { ...kb, key: null, label: null } : kb)),
      })),

      startRecording: (action) => set({ recording: action, recordingError: null }),
      stopRecording: () => set({ recording: null, recordingError: null }),
    }),
    {
      name: "flux-keybinds",
      partialize: (state) => ({ keybinds: state.keybinds }),
    }
  )
);

/**
 * The key bound to push to talk, or null. A key alone doesn't turn push to talk on: the switch in
 * Settings, Voice & Audio does (`audioSettings.pushToTalk`), and the key is kept while it's off.
 */
export function pushToTalkKey(keybinds = useKeybindsStore.getState().keybinds): string | null {
  return keybinds.find((kb) => kb.action === "push-to-talk")?.key ?? null;
}
