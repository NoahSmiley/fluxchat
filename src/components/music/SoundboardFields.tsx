import { lazy, Suspense, useState } from "react";
import type { CustomEmoji } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { renderEmoji } from "@/lib/emoji.js";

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

/** Name, emoji and volume inputs shared by the add and edit sound forms. */
export function SoundboardFields({
  serverId, customEmojis, name, emoji, volume,
  onNameChange, onEmojiChange, onVolumeChange, autoFocusName,
}: SoundboardFieldsProps) {
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);

  return (
    <>
      <div className="settings-row settings-row-col">
        <span className="settings-row-label">Name</span>
        <input
          type="text"
          placeholder="e.g. Airhorn"
          value={name}
          maxLength={32}
          onChange={(e) => onNameChange(e.target.value)}
          className="settings-input"
          autoFocus={autoFocusName}
        />
      </div>

      <div className="settings-row settings-row-col">
        <span className="settings-row-label">Emoji</span>
        <div style={{ position: "relative", display: "inline-block" }}>
          <div
            className="emoji-picker-trigger"
            onClick={() => setShowEmojiPicker((open) => !open)}
            title="Choose emoji"
          >
            {emoji
              ? <span dangerouslySetInnerHTML={{ __html: renderEmoji(emoji, customEmojis, API_BASE) }} />
              : <span className="emoji-placeholder">🎵</span>}
          </div>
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
      </div>

      <div className="settings-row settings-row-col">
        <span className="settings-row-label">Volume — {Math.round(volume * 100)}%</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={volume}
          onChange={(e) => onVolumeChange(parseFloat(e.target.value))}
          style={{ width: "100%" }}
        />
      </div>
    </>
  );
}
