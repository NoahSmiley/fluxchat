import { useState } from "react";
import "./Motion.css";

/**
 * A number that rolls when it changes (docs/MOTION.md): going up, the new digits come up from
 * below as the old ones go up and out; going down, the other way. The old digits are drawn by the
 * stylesheet (from `data-from`), so the text is only ever the number. The first value just shows.
 */
export function RollingCount({ value, format = String, className }: {
  value: number;
  format?: (value: number) => string;
  className?: string;
}) {
  const [shown, setShown] = useState({ value, previous: null as number | null, turns: 0 });
  if (shown.value !== value) setShown({ value, previous: shown.value, turns: shown.turns + 1 });
  const text = format(value);
  const from = shown.previous === null ? null : format(shown.previous);
  const rolls = from !== null && from !== text;
  return (
    <span
      key={shown.turns}
      className={`ui-roll ${className ?? ""}`}
      data-roll={rolls ? (value > (shown.previous ?? value) ? "up" : "down") : undefined}
      data-from={rolls ? from : undefined}
    >
      <span className="ui-roll-in">{text}</span>
    </span>
  );
}
