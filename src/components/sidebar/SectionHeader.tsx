import type { ReactNode } from "react";

/** An 11px section label ("Channels", "Rooms") with an optional action on the right. */
export function SectionHeader({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="sidebar-section-header">
      <h2 className="sidebar-section-title type-2xs">{title}</h2>
      {action && <div className="sidebar-section-action">{action}</div>}
    </div>
  );
}
