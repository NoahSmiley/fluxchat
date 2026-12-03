import { useState } from "react";
import { ArrowLeft, Play } from "lucide-react";
import * as api from "@/lib/api/index.js";
import type { SoundboardSound, CustomEmoji } from "@/types/shared.js";
import { playSoundboardClip, soundboardAudioUrl } from "@/lib/soundboard.js";
import { Button, IconButton } from "@/components/ui/index.js";
import { SoundboardFields, SoundboardRow } from "./SoundboardFields.js";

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
      setError(err instanceof Error ? err.message : "The sound could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="sb-form">
      <div className="sb-form-head">
        <IconButton size="sm" label="Back to sounds" icon={<ArrowLeft />} onClick={onCancel} />
        <h2 className="sb-form-title">Edit sound</h2>
      </div>

      <div className="sb-rows">
        <SoundboardRow label="Audio file" description="The clip can't be changed; add a new sound instead.">
          <span className="sb-file" data-locked>
            <span className="sb-file-name" title={sound.audioFilename}>{sound.audioFilename}</span>
          </span>
        </SoundboardRow>

        <SoundboardFields
          customEmojis={customEmojis}
          name={name}
          emoji={emoji}
          volume={volume}
          onNameChange={setName}
          onEmojiChange={setEmoji}
          onVolumeChange={setVolume}
          autoFocusName
        />
      </div>

      {error && <p className="sb-error" role="alert">{error}</p>}

      <div className="sb-form-actions">
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button variant="secondary" icon={<Play />} onClick={() => playSoundboardClip(soundboardAudioUrl(sound), volume)}>
          Preview
        </Button>
        <Button variant="primary" onClick={handleSave} loading={saving} disabled={!name.trim()}>
          Save changes
        </Button>
      </div>
    </div>
  );
}
