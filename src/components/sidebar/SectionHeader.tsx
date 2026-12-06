import type { ReactNode } from "react";

/**
 * An 11px section label ("Channels", "Conversations") with an optional mark beside it (the DM
 * lock) and an optional action on the right.
 */
export function SectionHeader({ title, note, action }: { title: string; note?: ReactNode; action?: ReactNode }) {
  return (
    <div className="sidebar-section-header">
      <h2 className="sidebar-section-title type-2xs">{title}</h2>
      {note}
      {action && <div className="sidebar-section-action">{action}</div>}
    </div>
  );
}
