import { lazy, Suspense, useId, useState } from "react";
import { Music } from "lucide-react";
import type { CustomEmoji } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { renderEmoji } from "@/lib/emoji.js";
import { Input, Slider, Tooltip } from "@/components/ui/index.js";
import { SettingsRow } from "@/components/settings/SettingsSection.js";

const EmojiPicker = lazy(() => import("@/components/EmojiPicker.js"));

interface SoundboardFieldsProps {
  serverId: string;
  customEmojis: CustomEmoji[];
  name: string;
  emoji: string;
  volume: number;
  onNameChange: (name: string) => void;
  onEmojiChange: (emoji: string) => void;
  onVolumeChange: (volume: number) => void;
  autoFocusName?: boolean;
}

/** Name, emoji and volume rows shared by the add and edit sound forms. */
export function SoundboardFields({
  serverId, customEmojis, name, emoji, volume,
  onNameChange, onEmojiChange, onVolumeChange, autoFocusName,
}: SoundboardFieldsProps) {
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const nameId = useId();
  const emojiId = useId();
  const volumeId = useId();

  return (
    <>
      <SettingsRow label="Name" htmlFor={nameId}>
        <Input
          id={nameId}
          className="settings-field"
          placeholder="Airhorn"
          value={name}
          maxLength={32}
          onChange={(e) => onNameChange(e.target.value)}
          autoFocus={autoFocusName}
        />
      </SettingsRow>

      <SettingsRow label="Emoji" htmlFor={emojiId} description="Shown on the sound's button.">
        <div className="soundboard-emoji-anchor">
          <Tooltip content="Choose emoji" describe={false}>
            <button
              id={emojiId}
              type="button"
              className="emoji-picker-trigger"
              aria-label="Choose emoji"
              aria-expanded={showEmojiPicker}
              onClick={() => setShowEmojiPicker((open) => !open)}
            >
              {emoji
                ? <span dangerouslySetInnerHTML={{ __html: renderEmoji(emoji, customEmojis, API_BASE) }} />
                : <Music className="emoji-placeholder" />}
            </button>
          </Tooltip>
          {showEmojiPicker && (
            <Suspense fallback={null}>
              <EmojiPicker
                serverId={serverId}
                placement="right"
                onSelect={(picked) => { onEmojiChange(picked); setShowEmojiPicker(false); }}
                onClose={() => setShowEmojiPicker(false)}
              />
            </Suspense>
          )}
        </div>
      </SettingsRow>

      <SettingsRow label="Volume" htmlFor={volumeId}>
        <Slider
          id={volumeId}
          className="settings-slider"
          min={0}
          max={100}
          value={Math.round(volume * 100)}
          onChange={(percent) => onVolumeChange(percent / 100)}
          showValue
          formatValue={(percent) => `${percent}%`}
        />
      </SettingsRow>
    </>
  );
}
