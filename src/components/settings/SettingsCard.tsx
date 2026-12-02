import type { ReactNode } from "react";

export function SettingsCard({ title, description, children }: {
  title?: string;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="settings-card">
      {title && <h3 className="settings-card-title">{title}</h3>}
      {description && <p className="settings-card-desc">{description}</p>}
      {children}
    </div>
  );
}

/** A labelled settings line with its control (button, toggle, ...) on the right. */
export function SettingsRow({ label, description, children }: {
  label: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-info">
        <span className="settings-row-label">{label}</span>
        {description && <span className="settings-row-desc">{description}</span>}
      </div>
      {children}
    </div>
  );
}

export function ToggleSwitch({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <button className={`toggle-switch ${checked ? "on" : ""}`} onClick={() => onChange(!checked)} role="switch" aria-checked={checked}>
      <span className="toggle-switch-thumb" />
    </button>
  );
}
