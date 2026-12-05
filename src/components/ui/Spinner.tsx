import "./Spinner.css";

/** The loading indicator: a thin arc that turns. Inherits its color; sized in px. */
export function Spinner({ size = 16, label = "Loading" }: { size?: number; label?: string }) {
  return (
    <span
      className="ui-spinner"
      role="progressbar"
      aria-label={label}
      style={{ "--spinner-size": `${size}px` }}
    />
  );
}
