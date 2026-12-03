import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Spinner } from "./Spinner.js";
import "./Button.css";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
/** sm 28px, md 32px, lg 40px tall. */
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** A lucide icon before the label; sized by the button. */
  icon?: ReactNode;
  /** A lucide icon after the label (a chevron, an external-link mark). */
  iconEnd?: ReactNode;
  /** Shows a spinner in place of the icon and ignores presses. */
  loading?: boolean;
  fullWidth?: boolean;
  ref?: Ref<HTMLButtonElement>;
  /** Showcase only: render a state (hover, active, focus) without the pointer. */
  "data-force"?: string;
}

/** Text button. Sentence case labels ("Create room"); put the primary action last in a row. */
export function Button({
  variant = "secondary", size = "md", icon, iconEnd, loading = false, fullWidth = false,
  type = "button", className, children, disabled, onClick, ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={`ui-btn ${className ?? ""}`}
      data-variant={variant}
      data-size={size}
      data-full-width={fullWidth || undefined}
      data-loading={loading || undefined}
      aria-busy={loading || undefined}
      disabled={disabled}
      onClick={loading ? undefined : onClick}
    >
      {loading ? <Spinner size={size === "lg" ? 16 : 14} label="Working" /> : icon}
      {children !== undefined && children !== null && <span className="ui-btn-label">{children}</span>}
      {iconEnd}
    </button>
  );
}
