import { useEffect, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { pushLayer } from "@/components/ui/internal/layers.js";
import { Toggle } from "@/components/ui/index.js";

/**
 * Settings pages are built from sections (an 11px label over hairline-separated rows) and rows
 * (label and description on the left, the control on the right). No cards.
 */
export function SettingsSection({ label, children }: { label?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="settings-section" aria-labelledby={label ? id : undefined}>
      {label && <h2 id={id} className="settings-section-label">{label}</h2>}
      <div className="settings-section-rows">{children}</div>
    </section>
  );
}

export interface SettingsRowProps {
  label: ReactNode;
  description?: ReactNode;
  /** The control's id, so the label names it and clicking the label reaches it. */
  htmlFor?: string;
  /** The control, on the right. */
  children?: ReactNode;
  /** Full-width content under the label and control: meters, editors, errors. */
  below?: ReactNode;
  /** Top-align the control (a tall description beside a short control). */
  alignTop?: boolean;
  className?: string;
}

export function SettingsRow({ label, description, htmlFor, children, below, alignTop, className }: SettingsRowProps) {
  return (
    <div className={`settings-row ${className ?? ""}`} data-align={alignTop ? "top" : undefined}>
      <div className="settings-row-info">
        {htmlFor
          ? <label htmlFor={htmlFor} className="settings-row-label">{label}</label>
          : <span className="settings-row-label">{label}</span>}
        {description && <span className="settings-row-desc">{description}</span>}
      </div>
      {children !== undefined && children !== null && children !== false && (
        <div className="settings-row-control">{children}</div>
      )}
      {below && <div className="settings-row-below">{below}</div>}
    </div>
  );
}

/** A row whose control is an on/off switch; the label names the switch and toggles it. */
export function ToggleRow({ label, description, checked, onChange, disabled }: {
  label: string;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <SettingsRow label={label} description={description} htmlFor={id}>
      <Toggle id={id} checked={checked} onChange={onChange} disabled={disabled} />
    </SettingsRow>
  );
}

/** An error under a row or a form, read out when it appears. */
export function SettingsError({ children }: { children: ReactNode }) {
  return <p className="settings-error" role="alert">{children}</p>;
}

/**
 * While `active`, Escape inside `ref` calls `onEscape` instead of closing the settings sheet:
 * an inline edit (username, server name) cancels first, and the next Escape closes the sheet.
 */
export function useEscapeToCancel(active: boolean, ref: RefObject<HTMLElement | null>, onEscape: () => void) {
  const onEscapeRef = useRef(onEscape);
  useLayoutEffect(() => {
    onEscapeRef.current = onEscape;
  });
  useEffect(() => {
    if (!active) return;
    return pushLayer({
      contains: (target) => !!ref.current?.contains(target),
      node: () => ref.current,
      onEscape: () => onEscapeRef.current(),
    });
  }, [active, ref]);
}
