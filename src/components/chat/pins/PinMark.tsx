import { Pin } from "lucide-react";
import { Tooltip } from "@/components/ui/index.js";
import "./pins.css";

/** A pinned message's mark at the end of its text: a small muted pin, and who pinned it on hover. */
export function PinMark({ by }: { by: string }) {
  const label = `Pinned by ${by}`;
  return (
    <Tooltip content={label}>
      <span className="msg-pinned" role="img" aria-label={label} tabIndex={-1}>
        <Pin aria-hidden="true" />
      </span>
    </Tooltip>
  );
}
