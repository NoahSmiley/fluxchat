import type { ReactNode } from "react";
import "./Badge.css";

export type BadgeTone = "neutral" | "accent" | "danger" | "mention";

export interface BadgeProps {
  /** A short label ("Owner", "Beta"). Ignored when count is set. */
  children?: ReactNode;
  /** A number in a pill (unread counts), capped at max with a "+". */
  count?: number;
  max?: number;
  /** neutral by default; accent for active things, mention only for mentions of you. */
  tone?: BadgeTone;
  /** soft: tinted (default for labels); solid: filled (default for counts). */
  variant?: "soft" | "solid";
  /** Just a dot, for "something new here" without a number. */
  dot?: boolean;
  className?: string;
  title?: string;
}

/** A small status label, a count, or a dot. */
export function Badge({ children, count, max = 99, tone = "neutral", variant, dot = false, className, title }: BadgeProps) {
  const kind = dot ? "dot" : count !== undefined ? "count" : "label";
  const fill = variant ?? (kind === "label" ? "soft" : "solid");
  const text = kind === "count" ? (count! > max ? `${max}+` : String(count)) : kind === "label" ? children : null;
  return (
    <span
      className={`ui-badge ${className ?? ""}`}
      data-kind={kind}
      data-tone={tone}
      data-variant={fill}
      title={title}
      role={kind === "dot" ? "img" : undefined}
      aria-label={kind === "dot" ? (title ?? "New") : undefined}
    >
      {text}
    </span>
  );
}
