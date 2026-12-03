import { AudioLines, MoreHorizontal, Pencil, Play, Trash2 } from "lucide-react";
import type { SoundboardSound, CustomEmoji } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { renderEmoji } from "@/lib/emoji.js";
import { playSoundboardClip, soundboardAudioUrl } from "@/lib/soundboard.js";
import { DropdownMenu, IconButton } from "@/components/ui/index.js";

interface SoundboardListItemProps {
  sound: SoundboardSound;
  customEmojis: CustomEmoji[];
  onEdit: (sound: SoundboardSound) => void;
  onDelete: (sound: SoundboardSound) => void;
}

/** A sound in the settings list: its emoji, name, who added it and its volume, then preview and more. */
export function SoundboardListItem({ sound, customEmojis, onEdit, onDelete }: SoundboardListItemProps) {
  return (
    <li className="soundboard-list-item">
      <span className="soundboard-btn-icon" aria-hidden="true">
        {sound.emoji
          ? <span className="soundboard-btn-emoji" dangerouslySetInnerHTML={{ __html: renderEmoji(sound.emoji, customEmojis, API_BASE) }} />
          : <AudioLines />}
      </span>
      <div className="soundboard-list-info">
        <span className="soundboard-list-name">{sound.name}</span>
        <span className="soundboard-list-meta">Added by {sound.creatorUsername}</span>
      </div>
      <span className="soundboard-list-vol" title="Volume">{Math.round(sound.volume * 100)}%</span>
      <IconButton
        size="sm"
        label={`Preview ${sound.name}`}
        icon={<Play />}
        onClick={() => playSoundboardClip(soundboardAudioUrl(sound), sound.volume)}
      />
      <DropdownMenu
        aria-label={`${sound.name} actions`}
        align="end"
        trigger={<IconButton size="sm" label={`More for ${sound.name}`} icon={<MoreHorizontal />} />}
        items={[
          { label: "Edit", icon: <Pencil />, onClick: () => onEdit(sound) },
          { type: "separator" },
          { label: "Delete", icon: <Trash2 />, danger: true, onClick: () => onDelete(sound) },
        ]}
      />
    </li>
  );
}
