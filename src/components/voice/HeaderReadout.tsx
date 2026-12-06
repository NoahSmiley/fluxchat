import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Tooltip } from "@/components/ui/index.js";

interface HeaderReadoutProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: ReactNode;
  /** The state in a word: "Encrypted", "Good". */
  word: string;
  /** The state in full, for the tooltip when only the icon shows. */
  detail: string;
  /** The header is narrow: calm states show only their icon. */
  compact: boolean;
  /** Something is wrong: the word stays, however narrow the header. */
  alert?: boolean;
}

/**
 * A readout in the call header (encryption, connection): an icon and a word, opening its details
 * on click. In a narrow header a calm state keeps its icon and drops its word, which moves to a
 * tooltip; an alert keeps its word. Popover passes its trigger props through to the button.
 */
export function HeaderReadout({ icon, word, detail, compact, alert = false, ...button }: HeaderReadoutProps) {
  const iconOnly = compact && !alert;
  // Always inside the tooltip, which has nothing to say while the word shows: the button stays
  // the same element as the header narrows and widens.
  return (
    <Tooltip content={iconOnly ? detail : null} side="bottom" describe={false}>
      <button type="button" {...button}>
        {icon}
        {!iconOnly && <span className="call-header-word">{word}</span>}
      </button>
    </Tooltip>
  );
}
