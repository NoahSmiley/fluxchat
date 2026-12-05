import type { ButtonHTMLAttributes } from "react";
import "./Toggle.css";

export interface ToggleProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "role"> {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Showcase only: render a state (hover, focus) without the pointer. */
  "data-force"?: string;
}

/**
 * An on/off switch (role="switch"). Name it with aria-label, or aria-labelledby pointing at the
 * row's label. The track turns accent when on.
 */
export function Toggle({ checked, onChange, ...rest }: ToggleProps) {
  return (
    <button {...rest} type="button" role="switch" aria-checked={checked} className="ui-toggle" onClick={() => onChange(!checked)}>
      <span className="ui-toggle-thumb" />
    </button>
  );
}
