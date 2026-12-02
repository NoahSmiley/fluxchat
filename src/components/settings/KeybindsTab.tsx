import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { X } from "lucide-react";
import { useKeybindsStore, type KeybindAction, type KeybindEntry } from "@/stores/keybinds.js";
import { SettingsCard, SettingsRow } from "./SettingsCard.js";

const ACTIONS: Record<KeybindAction, { label: string; description: string }> = {
  "push-to-talk": { label: "Push to Talk", description: "Hold key to unmute, release to mute" },
  "push-to-mute": { label: "Push to Mute", description: "Hold key to mute, release to unmute" },
  "toggle-mute": { label: "Toggle Mute", description: "Press to toggle microphone mute" },
  "toggle-deafen": { label: "Toggle Deafen", description: "Press to toggle deafen (mutes all audio)" },
};

function KeybindButton({ entry }: { entry: KeybindEntry }) {
  const { recording, startRecording, stopRecording, clearKeybind } = useKeybindsStore(useShallow((s) => ({
    recording: s.recording, startRecording: s.startRecording, stopRecording: s.stopRecording, clearKeybind: s.clearKeybind,
  })));
  const isRecording = recording === entry.action;

  return (
    <div className="keybind-button-group">
      <button
        className={`keybind-button ${isRecording ? "recording" : ""}`}
        onClick={() => (isRecording ? stopRecording() : startRecording(entry.action))}
      >
        {isRecording ? "Press a key..." : (entry.label ?? "Not set")}
      </button>
      {entry.key && (
        <button className="keybind-clear" onClick={() => clearKeybind(entry.action)} title="Clear keybind">
          <X size={12} />
        </button>
      )}
    </div>
  );
}

export function KeybindsTab() {
  const keybinds = useKeybindsStore((s) => s.keybinds);

  // Leaving the tab (or closing settings) abandons any half-recorded keybind.
  useEffect(() => () => useKeybindsStore.getState().stopRecording(), []);

  return (
    <SettingsCard title="Voice Controls" description="Active only when connected to a voice channel.">
      {keybinds.map((entry) => (
        <SettingsRow key={entry.action} label={ACTIONS[entry.action].label} description={ACTIONS[entry.action].description}>
          <KeybindButton entry={entry} />
        </SettingsRow>
      ))}
    </SettingsCard>
  );
}
