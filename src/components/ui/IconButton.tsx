import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Tooltip } from "./Tooltip.js";
import type { Side } from "./internal/position.js";
import "./IconButton.css";

/** sm 28px with a 16px icon (dense UI), md 32px with 18px (toolbars), lg 40px with 20px (call controls). */
export type IconButtonSize = "sm" | "md" | "lg";
export type IconButtonVariant = "ghost" | "secondary" | "primary" | "danger";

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
  /** Set false to drop the tooltip (only where the label is visible right beside the button). */
  tooltip?: boolean;
  ref?: Ref<HTMLButtonElement>;
  /** Showcase only: render a state (hover, active, focus) without the pointer. */
  "data-force"?: string;
}

/** A square button with only an icon. It always has a tooltip naming it. */
export function IconButton({
  label, icon, size = "md", variant = "ghost", pressed, pressedTone, shortcut, tooltipSide = "top", tooltip = true,
  type = "button", className, ...rest
}: IconButtonProps) {
  const button = (
    <button
      {...rest}
      type={type}
      aria-label={label}
      aria-pressed={pressed}
      aria-keyshortcuts={shortcut}
      className={`ui-icon-btn ${className ?? ""}`}
      data-size={size}
      data-variant={variant}
      data-pressed-tone={pressedTone === "danger" ? "danger" : undefined}
    >
      {icon}
    </button>
  );
  if (!tooltip) return button;
  return (
    <Tooltip content={label} shortcut={shortcut} side={tooltipSide} describe={false}>
      {button}
    </Tooltip>
  );
}
