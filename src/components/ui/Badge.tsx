import type { HTMLAttributes, ReactNode, Ref } from "react";
import { RollingCount } from "./RollingCount.js";
import "./Badge.css";

type BadgeTone = "neutral" | "accent" | "danger" | "mention";

export interface BadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  /** A short label ("Owner", "Beta"). Ignored when count is set. */
  children?: ReactNode;
  /** A number in a pill (unread counts), capped at 99 with a "+". It rolls as it changes. */
  count?: number;
  /** neutral by default; accent for active things, mention only for mentions of you. */
  tone?: BadgeTone;
  /** soft: tinted (default for labels); solid: filled (default for counts). */
  variant?: "soft" | "solid";
  ref?: Ref<HTMLSpanElement>;
}

const capped = (n: number) => (n > 99 ? "99+" : String(n));

/**
 * A small status label or a count. To pop in as it appears and shrink away as it goes, put it in
 * an Appear and give it the `ui-pop` class (docs/MOTION.md).
 */
export function Badge({ children, count, tone = "neutral", variant, className, ...rest }: BadgeProps) {
  const kind = count === undefined ? "label" : "count";
  return (
    <span {...rest} className={`ui-badge ${className ?? ""}`} data-kind={kind} data-tone={tone} data-variant={variant ?? (kind === "label" ? "soft" : "solid")}>
      {count === undefined ? children : <RollingCount value={count} format={capped} />}
    </span>
  );
}
