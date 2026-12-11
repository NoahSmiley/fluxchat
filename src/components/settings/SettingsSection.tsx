import { useEffect, useId, useLayoutEffect, useRef, type HTMLAttributes, type ReactNode, type Ref, type RefObject } from "react";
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
      {label && <h2 id={id} className="settings-section-label type-2xs">{label}</h2>}
      <div className="settings-section-rows">{children}</div>
    </section>
  );
}

export interface SettingsRowProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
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
}

/** A row; it takes a ref and attributes on its root, so Appear can bring it in and out (ui-drop). */
export function SettingsRow({ label, description, htmlFor, children, below, alignTop, className, ref, ...rest }: SettingsRowProps & { ref?: Ref<HTMLDivElement> }) {
  return (
    <div {...rest} ref={ref} className={`settings-row ${className ?? ""}`} data-align={alignTop ? "top" : undefined}>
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
export function ToggleRow({ label, description, checked, onChange, disabled, below }: {
  label: string;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  below?: ReactNode;
}) {
  const id = useId();
  return (
    <SettingsRow label={label} description={description} htmlFor={id} below={below}>
      <Toggle id={id} checked={checked} onChange={onChange} disabled={disabled} />
    </SettingsRow>
  );
}

/** An error under a row or a form, read out when it appears. */
export function SettingsError({ children }: { children: ReactNode }) {
  return <p className="settings-error" role="alert">{children}</p>;
}

/** A thin bar with the percentage beside it (an update downloading, an emoji uploading). */
export function SettingsProgress({ label, value }: { label: string; value: number }) {
  return (
    <div className="progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      <div className="progress-track">
        <div className="progress-fill" style={{ width: `${value}%` }} />
      </div>
      <span className="progress-value">{value}%</span>
    </div>
  );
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
