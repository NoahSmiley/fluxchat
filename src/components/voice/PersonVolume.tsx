import { Slider } from "@/components/ui/index.js";

/**
 * How loud we hear someone, 0 to 200%: in their call tile's volume popover and when they are
 * right-clicked in the sidebar's room card.
 */
export function PersonVolume({ username, volume, onChange }: {
  username: string;
  /** 0..2, 1 as they send it. */
  volume: number;
  onChange: (volume: number) => void;
}) {
  return (
    <div className="call-volume-popover">
      <span className="call-volume-label">Volume for {username}</span>
      <Slider
        aria-label={`Volume for ${username}`}
        min={0}
        max={200}
        step={5}
        value={Math.round(volume * 100)}
        onChange={(v) => onChange(v / 100)}
        showValue
        formatValue={(v) => `${v}%`}
      />
    </div>
  );
}
