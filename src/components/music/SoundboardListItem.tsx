import { Music, Pencil, Play, Trash2 } from "lucide-react";
import type { SoundboardSound, CustomEmoji } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { renderEmoji } from "@/lib/emoji.js";
import { playSoundboardClip, soundboardAudioUrl } from "@/lib/soundboard.js";
import { IconButton } from "@/components/ui/index.js";

interface SoundboardListItemProps {
  sound: SoundboardSound;
  customEmojis: CustomEmoji[];
  onEdit: (sound: SoundboardSound) => void;
  onDelete: (soundId: string) => void;
}

/** One sound in the settings list: its emoji, name and volume, and preview, edit and delete. */
export function SoundboardListItem({ sound, customEmojis, onEdit, onDelete }: SoundboardListItemProps) {
  return (
    <div className="settings-row soundboard-list-item">
      <span className="soundboard-list-icon" aria-hidden="true">
        {sound.emoji
          ? <span className="soundboard-btn-emoji" dangerouslySetInnerHTML={{ __html: renderEmoji(sound.emoji, customEmojis, API_BASE) }} />
          : <Music />}
      </span>
      <span className="settings-row-label soundboard-list-name">{sound.name}</span>
      <span className="soundboard-list-vol">{Math.round(sound.volume * 100)}%</span>
      <span className="settings-actions">
        <IconButton size="sm" label="Play" icon={<Play />} onClick={() => playSoundboardClip(soundboardAudioUrl(sound), sound.volume)} />
        <IconButton size="sm" label="Edit" icon={<Pencil />} onClick={() => onEdit(sound)} />
        <IconButton size="sm" label="Delete" icon={<Trash2 />} onClick={() => onDelete(sound.id)} />
      </span>
    </div>
  );
}
