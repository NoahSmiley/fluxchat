import type { Sticker } from "@/types/shared.js";
import { SegmentedControl } from "@/components/ui/index.js";
import "./picker.css";

/** The composer's picker: emoji, the server's stickers, and GIFs. The reaction picker stays emoji only. */
export type PickerTab = "emoji" | "stickers";

/** What the composer's picker adds to the emoji picker: its other tabs. */
export interface PickerExtras {
  /** The tab it opens on. */
  tab: PickerTab;
  /** Sends a sticker at once (with the reply quote when replying). */
  onSticker: (sticker: Sticker) => void;
}

const LABELS: Record<PickerTab, string> = { emoji: "Emoji", stickers: "Stickers" };

/** The tabs along the top of the composer's picker. */
export function PickerTabs({ value, onChange }: { value: PickerTab; onChange: (tab: PickerTab) => void }) {
  const tabs: PickerTab[] = ["emoji", "stickers"];
  return (
    <div className="xp-tabs">
      <SegmentedControl
        size="sm"
        fullWidth
        aria-label="Show"
        value={value}
        onChange={onChange}
        options={tabs.map((tab) => ({ value: tab, label: LABELS[tab] }))}
      />
    </div>
  );
}
