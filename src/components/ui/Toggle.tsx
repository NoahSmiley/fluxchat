import type { ButtonHTMLAttributes } from "react";
import "./Toggle.css";

export interface ToggleProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "role"> {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** sm 26x16, md 32x18. */
  size?: "sm" | "md";
  /** Showcase only: render a state (hover, focus) without the pointer. */
  "data-force"?: string;
}

/**
 * An on/off switch (role="switch"). Name it with aria-label, or aria-labelledby pointing at the
 * row's label. The track turns accent when on.
 */
export function Toggle({ checked, onChange, size = "md", className, disabled, onClick, ...rest }: ToggleProps) {
  return (
    <button
      {...rest}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className={`ui-toggle ${className ?? ""}`}
      data-size={size}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) onChange(!checked);
      }}
    >
      <span className="ui-toggle-thumb" />
    </button>
  );
}
