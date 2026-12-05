import type { ReactNode } from "react";

/** A labelled field in a dialog form: an 11px label over the control, with an optional hint. */
export function DialogField({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="dialog-field">
      <span className="dialog-field-label type-2xs">{label}</span>
      {children}
      {hint && <span className="dialog-field-hint">{hint}</span>}
    </label>
  );
}

/** An error inside a dialog, read out when it appears. */
export function DialogError({ children }: { children: ReactNode }) {
  return <p className="dialog-error" role="alert">{children}</p>;
}
