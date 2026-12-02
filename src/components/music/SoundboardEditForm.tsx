import { useState } from "react";
import { Play, X } from "lucide-react";
import * as api from "@/lib/api/index.js";
import type { SoundboardSound, CustomEmoji } from "@/types/shared.js";
import { playSoundboardClip, soundboardAudioUrl } from "@/lib/soundboard.js";
import { SoundboardFields } from "./SoundboardFields.js";

interface SoundboardEditFormProps {
  serverId: string;
  sound: SoundboardSound;
  customEmojis: CustomEmoji[];
  onSave: (updated: SoundboardSound) => void;
  onCancel: () => void;
}

export function SoundboardEditForm({ serverId, sound, customEmojis, onSave, onCancel }: SoundboardEditFormProps) {
  const [name, setName] = useState(sound.name);
  const [emoji, setEmoji] = useState(sound.emoji ?? "");
  const [volume, setVolume] = useState(sound.volume);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleSave() {
    if (!name.trim()) return;
    setSaving(true);
    setError("");
    try {
      onSave(await api.updateSoundboardSound(serverId, sound.id, {
        name: name.trim(),
        emoji: emoji.trim() || undefined,
        volume,
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="soundboard-add-form">
      <div className="soundboard-add-header">
        <h3>Edit Sound</h3>
        <button className="icon-btn" onClick={onCancel}><X size={16} /></button>
      </div>

      {error && <div className="auth-error">{error}</div>}

      <div className="settings-row settings-row-col">
        <span className="settings-row-label">Audio File</span>
        <div className="soundboard-file-locked">
          <span>{sound.audioFilename}</span>
        </div>
      </div>

      <SoundboardFields
        serverId={serverId}
        customEmojis={customEmojis}
        name={name}
        emoji={emoji}
        volume={volume}
        onNameChange={setName}
        onEmojiChange={setEmoji}
        onVolumeChange={setVolume}
        autoFocusName
      />

      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button className="btn-small" onClick={() => playSoundboardClip(soundboardAudioUrl(sound), volume)}>
          <Play size={12} /> Preview
        </button>
        <button
          className="btn-small btn-primary"
          onClick={handleSave}
          disabled={saving || !name.trim()}
        >
          {saving ? "Saving..." : "Save Sound"}
        </button>
      </div>
    </div>
  );
}
