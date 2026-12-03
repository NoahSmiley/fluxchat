import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import "./SegmentedControl.css";

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  /** A lucide icon before the label, or alone (then give aria-label). */
  icon?: ReactNode;
  disabled?: boolean;
  "aria-label"?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: SegmentOption<T>[];
  /** Names the group for screen readers ("Sidebar position"). */
  "aria-label": string;
  /** sm 28px, md 32px tall. */
  size?: "sm" | "md";
  /** Stretch to the container, segments sharing the width equally. */
  fullWidth?: boolean;
  disabled?: boolean;
  className?: string;
}

/**
 * One choice from a small set (2 to 5), shown all at once. A radio group: arrow keys move the
 * choice, and the raised indicator slides to it.
 */
export function SegmentedControl<T extends string>({
  value, onChange, options, size = "md", fullWidth = false, disabled = false, className, "aria-label": ariaLabel,
}: SegmentedControlProps<T>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);
  const [animate, setAnimate] = useState(false);
  const selectedIndex = options.findIndex((o) => o.value === value);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const button = root.querySelectorAll<HTMLElement>(".ui-segment")[selectedIndex];
      setIndicator(button ? { left: button.offsetLeft, width: button.offsetWidth } : null);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [selectedIndex, options.length]);

  // Slide only for changes after the first placement, not on mount.
  useLayoutEffect(() => {
    if (indicator && !animate) setAnimate(true);
  }, [indicator, animate]);

  const enabled = options.map((o, i) => (o.disabled || disabled ? -1 : i)).filter((i) => i >= 0);

  function move(e: KeyboardEvent, delta: number | "first" | "last") {
    e.preventDefault();
    if (enabled.length === 0) return;
    const at = enabled.indexOf(selectedIndex);
    const next =
      delta === "first" ? enabled[0]
      : delta === "last" ? enabled[enabled.length - 1]
      : enabled[(at + delta + enabled.length) % enabled.length];
    onChange(options[next].value);
    rootRef.current?.querySelectorAll<HTMLElement>(".ui-segment")[next]?.focus();
  }

  return (
    <div
      ref={rootRef}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={`ui-segmented ${className ?? ""}`}
      data-size={size}
      data-full-width={fullWidth || undefined}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowDown") move(e, 1);
        else if (e.key === "ArrowLeft" || e.key === "ArrowUp") move(e, -1);
        else if (e.key === "Home") move(e, "first");
        else if (e.key === "End") move(e, "last");
      }}
    >
      {indicator && (
        <span
          className="ui-segmented-indicator"
          data-animate={animate || undefined}
          style={{ width: indicator.width, transform: `translateX(${indicator.left}px)` }}
          aria-hidden="true"
        />
      )}
      {options.map((option, i) => {
        const checked = i === selectedIndex;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={option["aria-label"]}
            disabled={disabled || option.disabled}
            tabIndex={checked || (selectedIndex < 0 && i === enabled[0]) ? 0 : -1}
            className="ui-segment"
            onClick={() => onChange(option.value)}
          >
            {option.icon}
            {option.label !== undefined && option.label !== null && option.label !== "" && <span>{option.label}</span>}
          </button>
        );
      })}
    </div>
  );
}
