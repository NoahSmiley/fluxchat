import { lazy, Suspense, useId, useState, type ReactNode } from "react";
import { Smile } from "lucide-react";
import type { CustomEmoji } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { renderEmoji } from "@/lib/emoji.js";
import { Button, Input, Slider } from "@/components/ui/index.js";

const EmojiPicker = lazy(() => import("@/components/EmojiPicker.js"));

/** A settings row: the label and its description on the left, the control on the right. */
export function SoundboardRow({ label, description, htmlFor, children }: {
  label: string;
  description?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="sb-row">
      <div className="sb-row-text">
        <label className="sb-row-label" htmlFor={htmlFor}>{label}</label>
        {description && <span className="sb-row-desc">{description}</span>}
      </div>
      <div className="sb-row-control">{children}</div>
    </div>
  );
}

interface SoundboardFieldsProps {
  customEmojis: CustomEmoji[];
  name: string;
  emoji: string;
  volume: number;
  onNameChange: (name: string) => void;
  onEmojiChange: (emoji: string) => void;
  onVolumeChange: (volume: number) => void;
  autoFocusName?: boolean;
}

/** Name, emoji and volume, shared by the add and edit sound forms. */
export function SoundboardFields({
  customEmojis, name, emoji, volume, onNameChange, onEmojiChange, onVolumeChange, autoFocusName,
}: SoundboardFieldsProps) {
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const nameId = useId();
  const emojiId = useId();
  const volumeId = useId();

  return (
    <>
      <SoundboardRow label="Name" description="Shown on the button, up to 32 characters." htmlFor={nameId}>
        <Input
          id={nameId}
          className="sb-field"
          placeholder="Airhorn"
          value={name}
          maxLength={32}
          onChange={(e) => onNameChange(e.target.value)}
          autoFocus={autoFocusName}
        />
      </SoundboardRow>

      <SoundboardRow label="Emoji" description="Optional. Shown beside the name." htmlFor={emojiId}>
        <span className="sb-emoji-anchor">
          <Button
            id={emojiId}
            variant="secondary"
            icon={emoji ? undefined : <Smile />}
            onClick={() => setShowEmojiPicker((open) => !open)}
            aria-label={emoji ? "Change emoji" : "Choose emoji"}
          >
            {emoji
              ? <span className="sb-emoji-value" dangerouslySetInnerHTML={{ __html: renderEmoji(emoji, customEmojis, API_BASE) }} />
              : "Choose"}
          </Button>
          {emoji && (
            <Button variant="ghost" size="sm" onClick={() => onEmojiChange("")}>Remove</Button>
          )}
          {showEmojiPicker && (
            <Suspense fallback={null}>
              <EmojiPicker
                placement="right"
                onSelect={(picked) => { onEmojiChange(picked); setShowEmojiPicker(false); }}
                onClose={() => setShowEmojiPicker(false)}
              />
            </Suspense>
          )}
        </span>
      </SoundboardRow>

      <SoundboardRow label="Volume" description="How loud it plays, before each listener's own volume." htmlFor={volumeId}>
        <Slider
          id={volumeId}
          className="sb-field"
          min={0}
          max={100}
          value={Math.round(volume * 100)}
          onChange={(v) => onVolumeChange(v / 100)}
          showValue
          formatValue={(v) => `${v}%`}
        />
      </SoundboardRow>
    </>
  );
}
