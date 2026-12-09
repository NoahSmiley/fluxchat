import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { X } from "lucide-react";
import { useKeybindsStore, type KeybindAction, type KeybindEntry } from "@/stores/keybinds.js";
import { IconButton } from "@/components/ui/index.js";
import { GlobalKeyAccessRow } from "./GlobalKeyAccessRow.js";
import { SettingsRow, SettingsSection } from "./SettingsSection.js";

const ACTIONS: Record<KeybindAction, { label: string; description: string }> = {
  "push-to-talk": { label: "Push to talk", description: "Hold to talk while push to talk is on in Voice & Audio" },
  "push-to-mute": { label: "Push to mute", description: "Hold to stay quiet, let go to be heard again" },
  "toggle-mute": { label: "Toggle mute", description: "Mute or unmute your microphone" },
  "toggle-deafen": { label: "Toggle deafen", description: "Mute or unmute everything you hear" },
};

/**
 * The key bound to an action, as a keycap. Pressing it starts recording: the field holds a steady
 * accent border and waits for the next key or mouse button (Escape cancels).
 */
export function KeybindField({ entry }: { entry: KeybindEntry }) {
  const { recording, startRecording, stopRecording, clearKeybind } = useKeybindsStore(useShallow((s) => ({
    recording: s.recording, startRecording: s.startRecording, stopRecording: s.stopRecording, clearKeybind: s.clearKeybind,
  })));
  const isRecording = recording === entry.action;
  const { label } = ACTIONS[entry.action];

  return (
    <div className="keybind-field">
      <button
        type="button"
        className="keybind-button"
        data-recording={isRecording || undefined}
        aria-label={isRecording ? `${label}: press a key, or Escape to cancel` : `${label}: ${entry.label ?? "not set"}. Change`}
        onClick={() => (isRecording ? stopRecording() : startRecording(entry.action))}
      >
        {isRecording ? (
          <span className="keybind-prompt">Press keys</span>
        ) : entry.label ? (
          <kbd>{entry.label}</kbd>
        ) : (
          <span className="keybind-unset">Not set</span>
        )}
      </button>
      {entry.key && !isRecording ? (
        <IconButton size="sm" label="Clear" icon={<X />} onClick={() => clearKeybind(entry.action)} />
      ) : (
        <span className="keybind-clear-space" aria-hidden="true" />
      )}
    </div>
  );
}

/** Why the key or button just pressed can't be bound (a mouse's sixth button, an unnamed key). */
export function RecordingError() {
  const error = useKeybindsStore((s) => (s.recording ? s.recordingError : null));
  return error ? <p className="settings-note" role="alert">{error}</p> : null;
}

export function KeybindsTab() {
  const keybinds = useKeybindsStore((s) => s.keybinds);

  // Leaving the tab (or closing settings) abandons any half-recorded keybind.
  useEffect(() => () => useKeybindsStore.getState().stopRecording(), []);

  return (
    <SettingsSection label="Voice">
      {keybinds.map((entry) => (
        <SettingsRow
          key={entry.action}
          label={ACTIONS[entry.action].label}
          description={ACTIONS[entry.action].description}
        >
          <KeybindField entry={entry} />
        </SettingsRow>
      ))}
      <RecordingError />
      <GlobalKeyAccessRow />
      <p className="settings-footnote">Keybinds work only while you are in a room.</p>
    </SettingsSection>
  );
}
