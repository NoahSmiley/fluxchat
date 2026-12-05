import type { ReactNode } from "react";
import "./Badge.css";

type BadgeTone = "neutral" | "accent" | "danger" | "mention";

export interface BadgeProps {
  /** A short label ("Owner", "Beta"). Ignored when count is set. */
  children?: ReactNode;
  /** A number in a pill (unread counts), capped at 99 with a "+". */
  count?: number;
  /** neutral by default; accent for active things, mention only for mentions of you. */
  tone?: BadgeTone;
  /** soft: tinted (default for labels); solid: filled (default for counts). */
  variant?: "soft" | "solid";
  className?: string;
}

/** A small status label or a count. */
export function Badge({ children, count, tone = "neutral", variant, className }: BadgeProps) {
  const kind = count === undefined ? "label" : "count";
  return (
    <span className={`ui-badge ${className ?? ""}`} data-kind={kind} data-tone={tone} data-variant={variant ?? (kind === "label" ? "soft" : "solid")}>
      {count === undefined ? children : count > 99 ? "99+" : String(count)}
    </span>
  );
}
