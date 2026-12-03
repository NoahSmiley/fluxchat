import type { InputHTMLAttributes } from "react";
import "./Slider.css";

export interface SliderProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange" | "min" | "max" | "step" | "size"> {
  value: number;
  onChange: (value: number) => void;
  /** Called once when a drag or key press ends, for saving or sending the value. */
  onCommit?: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  /** Show the value at the end of the track, in tabular numbers. */
  showValue?: boolean;
  /** How the value reads, on screen and to screen readers: (v) => `${v}%`. */
  formatValue?: (value: number) => string;
  /** Showcase only: render a state (hover, focus) without the pointer. */
  "data-force"?: string;
}

/** A range control: accent fill up to the thumb. Keyboard comes from the native range input. */
export function Slider({
  value, onChange, onCommit, min = 0, max = 100, step = 1, showValue = false, formatValue = String,
  className, disabled, style, "data-force": force, ...rest
}: SliderProps) {
  const fill = max > min ? ((Math.min(Math.max(value, min), max) - min) / (max - min)) * 100 : 0;
  const text = formatValue(value);
  const commit = (e: { currentTarget: HTMLInputElement }) => onCommit?.(Number(e.currentTarget.value));

  return (
    <div
      className={`ui-slider ${className ?? ""}`}
      data-disabled={disabled || undefined}
      data-force={force}
      style={{ ...style, "--slider-fill": `${fill}%` }}
    >
      <input
        {...rest}
        type="range"
        className="ui-slider-input"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-valuetext={text}
        onChange={(e) => onChange(Number(e.currentTarget.value))}
        onPointerUp={commit}
        onKeyUp={commit}
      />
      {showValue && <output className="ui-slider-value" aria-hidden="true">{text}</output>}
    </div>
  );
}
