import type { ReactNode } from "react";

/**
 * A labelled field in a dialog form: a sentence-case label over the control, with an optional
 * hint. (Uppercase 11px labels are for section headings, not fields.)
 */
export function DialogField({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="dialog-field">
      <span className="dialog-field-label">{label}</span>
      {children}
      {hint && <span className="dialog-field-hint">{hint}</span>}
    </label>
  );
}

/** An error inside a dialog, read out when it appears. */
export function DialogError({ children }: { children: ReactNode }) {
  return <p className="dialog-error" role="alert">{children}</p>;
}
