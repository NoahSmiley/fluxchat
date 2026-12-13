import type { KeyboardEvent } from "react";
import { Slider } from "@/components/ui/index.js";

/** Up to here a point of volume is a step: the quiet end, where a small change is heard most. */
const FINE_BELOW = 20;

/**
 * The volume an arrow key moves to, in percent: one point at a time up to 20%, then to the next
 * multiple of 5, up to 200%.
 */
export function nudgeVolume(percent: number, up: boolean): number {
  if (up) return Math.min(200, percent < FINE_BELOW ? percent + 1 : Math.floor(percent / 5) * 5 + 5);
  return Math.max(0, percent <= FINE_BELOW ? percent - 1 : Math.ceil(percent / 5) * 5 - 5);
}

const ARROWS: Record<string, boolean> = { ArrowUp: true, ArrowRight: true, ArrowDown: false, ArrowLeft: false };

/**
 * How loud we hear someone, 0 to 200%: under their face on the call's stage when it's clicked
 * (or at the pointer, right-clicked) and when they are right-clicked in the sidebar's room card. Dragging moves a point at a time; the arrow keys too
 * at the quiet end, then 5 at a time (Page Up and Down move 20).
 */
export function PersonVolume({ username, volume, onChange, label = `Volume for ${username}` }: {
  username: string;
  /** 0..2, 1 as they send it. */
  volume: number;
  onChange: (volume: number) => void;
  /** What it is the volume of (their voice, unless said: "Stream volume for maya"). */
  label?: string;
}) {
  const percent = Math.round(volume * 100);
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    const up = ARROWS[e.key];
    if (up === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    onChange(nudgeVolume(percent, up) / 100);
  }
  return (
    <div className="call-volume-popover">
      <span className="call-volume-label">{label}</span>
      <Slider
        aria-label={label}
        min={0}
        max={200}
        step={1}
        value={percent}
        onChange={(v) => onChange(v / 100)}
        onKeyDown={onKeyDown}
        showValue
        formatValue={(v) => `${v}%`}
      />
    </div>
  );
}
