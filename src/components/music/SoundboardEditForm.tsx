import { useState } from "react";
import { Play } from "lucide-react";
import * as api from "@/lib/api/index.js";
import type { SoundboardSound, CustomEmoji } from "@/types/shared.js";
import { playSoundboardClip, soundboardAudioUrl } from "@/lib/soundboard.js";
import { Button } from "@/components/ui/index.js";
import { SettingsError, SettingsRow, SettingsSection } from "@/components/settings/SettingsSection.js";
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
      {error && <SettingsError>{error}</SettingsError>}

      <SettingsSection label="Edit sound">
        <SettingsRow label="Audio file" description={sound.audioFilename}>
          <span className="settings-value">Can't be changed</span>
        </SettingsRow>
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
      </SettingsSection>

      <div className="settings-form-actions">
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button icon={<Play />} onClick={() => playSoundboardClip(soundboardAudioUrl(sound), volume)}>Preview</Button>
        <Button variant="primary" onClick={handleSave} disabled={!name.trim()} loading={saving}>Save sound</Button>
      </div>
    </div>
  );
}
