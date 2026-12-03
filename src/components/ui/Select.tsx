import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Check, ChevronDown } from "lucide-react";
import { LayerPortal } from "./internal/LayerPortal.js";
import { pushLayer } from "./internal/layers.js";
import { rectOf } from "./internal/position.js";
import { floatingStyle, useFloating } from "./internal/useFloating.js";
import "./Select.css";

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  /** A second line in the list (not on the trigger). */
  description?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface SelectProps<T extends string> {
  value: T | null;
  onChange: (value: T) => void;
  options: SelectOption<T>[];
  placeholder?: string;
  /** sm 28px, md 32px tall. */
  size?: "sm" | "md";
  disabled?: boolean;
  /** The trigger's width: a CSS length, or "auto" to fit the chosen label. Default 100%. */
  width?: number | string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  id?: string;
  className?: string;
  /** Showcase only: render a state (hover, focus) without the pointer. */
  "data-force"?: string;
}

const TYPEAHEAD_RESET_MS = 600;

/**
 * Pick one value from a list (a select-only combobox). Focus stays on the trigger; arrows move
 * through the options, Enter or Space picks, Escape closes, and typing jumps to a label.
 */
export function Select<T extends string>({
  value, onChange, options, placeholder = "Select", size = "md", disabled = false, width, id, className,
  "aria-label": ariaLabel, "aria-labelledby": ariaLabelledBy, "data-force": force,
}: SelectProps<T>) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(() => options.findIndex((o) => o.value === value));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const typeahead = useRef({ text: "", at: 0 });

  const selectedIndex = options.findIndex((o) => o.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null;
  const enabled = options.flatMap((o, i) => (o.disabled ? [] : [i]));

  function openList() {
    setActive(selectedIndex >= 0 && !options[selectedIndex].disabled ? selectedIndex : (enabled[0] ?? -1));
    setOpen(true);
  }

  function choose(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    if (option.value !== value) onChange(option.value);
    setOpen(false);
  }

  function step(delta: 1 | -1) {
    const at = enabled.indexOf(active);
    if (enabled.length === 0) return;
    setActive(at < 0 ? enabled[0] : enabled[Math.min(Math.max(at + delta, 0), enabled.length - 1)]);
  }

  /** Jumps to the next label starting with what was typed; picks it at once while closed. */
  function findByTyping(char: string) {
    const now = Date.now();
    const state = typeahead.current;
    state.text = now - state.at > TYPEAHEAD_RESET_MS ? char : state.text + char;
    state.at = now;
    const from = open ? active : selectedIndex;
    const order = [...enabled.filter((i) => i > from), ...enabled.filter((i) => i <= from)];
    const match = order.find((i) => options[i].label.toLowerCase().startsWith(state.text.toLowerCase()));
    if (match === undefined) return;
    if (open) setActive(match);
    else if (options[match].value !== value) onChange(options[match].value);
  }

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        openList();
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        findByTyping(e.key);
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); step(1); break;
      case "ArrowUp": e.preventDefault(); step(-1); break;
      case "Home": e.preventDefault(); setActive(enabled[0] ?? -1); break;
      case "End": e.preventDefault(); setActive(enabled[enabled.length - 1] ?? -1); break;
      case "Enter":
      case " ":
        e.preventDefault();
        choose(active);
        break;
      case "Tab": setOpen(false); break;
      default:
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) findByTyping(e.key);
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        disabled={disabled}
        className={`ui-select ${className ?? ""}`}
        data-size={size}
        data-placeholder={!selected || undefined}
        data-force={force}
        style={width !== undefined ? { width } : undefined}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onKeyDown}
      >
        {selected?.icon && <span className="ui-select-icon">{selected.icon}</span>}
        <span className="ui-select-value">{selected?.label ?? placeholder}</span>
        <ChevronDown className="ui-select-chevron" aria-hidden="true" />
      </button>
      {open && (
        <SelectListbox
          id={listId}
          options={options}
          selectedIndex={selectedIndex}
          active={active}
          trigger={triggerRef}
          onActive={setActive}
          onChoose={choose}
          onDismiss={() => setOpen(false)}
        />
      )}
    </>
  );
}

function SelectListbox<T extends string>({ id, options, selectedIndex, active, trigger, onActive, onChoose, onDismiss }: {
  id: string;
  options: SelectOption<T>[];
  selectedIndex: number;
  active: number;
  trigger: RefObject<HTMLButtonElement | null>;
  onActive: (index: number) => void;
  onChoose: (index: number) => void;
  onDismiss: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const placement = useFloating(listRef, () => (trigger.current ? rectOf(trigger.current) : null), { side: "bottom", align: "start", offset: 4, track: true }, options.length);
  const onDismissRef = useRef(onDismiss);
  useLayoutEffect(() => {
    onDismissRef.current = onDismiss;
  });

  useEffect(() => pushLayer({
    contains: (target) => !!layerRef.current?.contains(target) || !!trigger.current?.contains(target),
    node: () => layerRef.current,
    onEscape: () => onDismissRef.current(),
    onOutsidePress: () => onDismissRef.current(),
  }), [trigger]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  return (
    <LayerPortal kind="dropdown" containerRef={layerRef}>
      <div
        ref={listRef}
        id={id}
        role="listbox"
        className="ui-select-list ui-motion"
        data-side={placement?.side ?? "bottom"}
        data-state="open"
        style={{ ...floatingStyle(placement), minWidth: trigger.current?.offsetWidth }}
        // Keep focus on the trigger while clicking an option.
        onMouseDown={(e) => e.preventDefault()}
      >
        <SelectOptionList id={id} options={options} selectedIndex={selectedIndex} active={active} onActive={onActive} onChoose={onChoose} />
      </div>
    </LayerPortal>
  );
}

/**
 * The options, without the floating listbox around them. Select renders them in its listbox;
 * the showcase renders them inside a static `.ui-select-list` to show the open state.
 */
export function SelectOptionList<T extends string>({ id, options, selectedIndex, active, onActive, onChoose }: {
  id: string;
  options: SelectOption<T>[];
  selectedIndex: number;
  active: number;
  onActive?: (index: number) => void;
  onChoose?: (index: number) => void;
}) {
  return options.map((option, i) => (
    <div
      key={option.value}
      id={`${id}-${i}`}
      role="option"
      aria-selected={i === selectedIndex}
      aria-disabled={option.disabled || undefined}
      data-index={i}
      data-active={i === active || undefined}
      className="ui-select-option"
      onMouseEnter={() => !option.disabled && onActive?.(i)}
      onClick={() => onChoose?.(i)}
    >
      {option.icon && <span className="ui-select-option-icon">{option.icon}</span>}
      <span className="ui-select-option-text">
        <span className="ui-select-option-label">{option.label}</span>
        {option.description && <span className="ui-select-option-description">{option.description}</span>}
      </span>
      {i === selectedIndex && <Check className="ui-select-option-check" aria-hidden="true" />}
    </div>
  ));
}
