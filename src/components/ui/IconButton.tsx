import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Tooltip } from "./Tooltip.js";
import type { Side } from "./internal/position.js";
import "./IconButton.css";

/** sm 28px with a 16px icon (dense UI), md 32px with 18px (toolbars), lg 40px with 20px (call controls). */
type IconButtonSize = "sm" | "md" | "lg";
type IconButtonVariant = "ghost" | "secondary" | "primary" | "danger";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "aria-label"> {
  /** What the button does, in sentence case. It is the accessible name and the tooltip. */
  label: string;
  /** A lucide icon element; the button sets its size. */
  icon: ReactNode;
  size?: IconButtonSize;
  variant?: IconButtonVariant;
  /** For toggles (mute, deafen, pin): sets aria-pressed and the accent "on" look. */
  pressed?: boolean;
  /**
   * The pressed look: accent (default) for something switched on, danger for a toggle whose "on"
   * state cuts something off (muted, deafened), so it never reads as active.
   */
  pressedTone?: "accent" | "danger";
  /** Shown in the tooltip after the label, e.g. "Mod+Shift+M". */
  shortcut?: string;
  tooltipSide?: Side;
  /**
   * How many of what it opens there are, after the icon (the channel header's threads): the
   * button widens to hold it. None at 0.
   */
  count?: number;
}

/** A square button with only an icon (and a count, when given). It always has a tooltip naming it. */
export function IconButton({
  label, icon, size = "md", variant = "ghost", pressed, pressedTone, shortcut, tooltipSide = "top", count = 0,
  type = "button", className, ...rest
}: IconButtonProps) {
  return (
    <Tooltip content={label} shortcut={shortcut} side={tooltipSide} describe={false}>
      <button
        {...rest}
        type={type}
        aria-label={count > 0 ? `${label}, ${count}` : label}
        aria-pressed={pressed}
        aria-keyshortcuts={shortcut}
        className={`ui-icon-btn ${className ?? ""}`}
        data-size={size}
        data-variant={variant}
        data-pressed-tone={pressedTone === "danger" ? "danger" : undefined}
        data-count={count > 0 || undefined}
      >
        {icon}
        {count > 0 && <span className="ui-icon-btn-count tabular-nums" aria-hidden="true">{count}</span>}
      </button>
    </Tooltip>
  );
}
