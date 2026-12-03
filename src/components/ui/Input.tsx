import type { InputHTMLAttributes, ReactNode, Ref } from "react";
import "./Input.css";

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  /** sm 28px, md 32px tall (the same heights as buttons, so they sit in a row). */
  size?: "sm" | "md";
  /** A lucide icon inside the field, on the left (search, link). */
  icon?: ReactNode;
  /** Marks the field as wrong: danger border, aria-invalid. */
  invalid?: boolean;
  ref?: Ref<HTMLInputElement>;
  /** Showcase only: render a state (hover, focus) without the pointer. */
  "data-force"?: string;
}

/** A single-line text field. Focus shows on its border; there is no focus ring around it. */
export function Input({ size = "md", icon, invalid = false, className, "data-force": force, ...rest }: InputProps) {
  return (
    <span className={`ui-input ${className ?? ""}`} data-size={size} data-invalid={invalid || undefined} data-force={force}>
      {icon && <span className="ui-input-icon" aria-hidden="true">{icon}</span>}
      <input {...rest} className="ui-input-field" aria-invalid={invalid || undefined} />
    </span>
  );
}
