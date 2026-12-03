import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { Check, ChevronRight } from "lucide-react";
import { focusWithoutScroll } from "./internal/focus.js";
import { rectOf, type Rect } from "./internal/position.js";
import { formatShortcut } from "./shortcut.js";

export interface MenuItem {
  /** Sentence case: "Copy link". */
  label: string;
  /** A lucide icon; shown at 16px. */
  icon?: ReactNode;
  /** A hint on the right, formatted for the platform: "Mod+C" reads ⌘C on macOS. */
  shortcut?: string;
  /** Makes this a checkable item: a check mark shows when true. */
  checked?: boolean;
  /** Destructive: drawn in the danger color. Group these last, after a separator. */
  danger?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  /** Opens beside the item on hover, click (when there's no onClick) or ArrowRight. */
  submenu?: MenuEntry[];
  /** Keep the menu open after onClick (a toggle the user may flip again). */
  keepOpen?: boolean;
}

export type MenuEntry = MenuItem | { type: "separator" } | { type: "label"; label: string };

export const isMenuItem = (entry: MenuEntry | undefined): entry is MenuItem => !!entry && !("type" in entry);
const hasSubmenu = (entry: MenuEntry | undefined) => isMenuItem(entry) && !!entry.submenu?.length;

/** Grace period for the pointer to travel from an item to its submenu. */
const SUBMENU_CLOSE_DELAY_MS = 150;
const TYPEAHEAD_RESET_MS = 600;

export interface OpenSubmenu {
  index: number;
  anchor: Rect;
  /** Opened from the keyboard: the submenu takes focus. */
  focusFirst: boolean;
}

export interface MenuListProps {
  entries: MenuEntry[];
  /** Close the whole menu (after an item runs, on Tab). */
  onClose: () => void;
  /** Submenus only: leave this level (ArrowLeft) and return to the parent item. */
  onBack?: () => void;
  /** "first" focuses the first item (opened from the keyboard); "list" focuses the menu itself. */
  autoFocus?: "first" | "list" | "none";
  /** Renders the open submenu, positioned by the caller. */
  renderSubmenu?: (submenu: OpenSubmenu, controls: { close: () => void; keepOpen: () => void; scheduleClose: () => void }) => ReactNode;
  listRef?: Ref<HTMLDivElement>;
  id?: string;
  className?: string;
  style?: CSSProperties;
  "aria-label"?: string;
  "data-side"?: string;
  "data-state"?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  /** Showcase only: draw this item as highlighted. */
  forceActive?: number;
}

/**
 * The inside of a menu: items, groups, separators, keyboard navigation (arrows, Home/End,
 * typeahead, Enter/Space, ArrowRight/ArrowLeft for submenus) and submenu hover intent.
 * Rendered by ContextMenu and DropdownMenu, or inline by the showcase.
 */
export function MenuList({
  entries, onClose, onBack, autoFocus = "list", renderSubmenu, listRef, id, className, style, forceActive,
  onMouseEnter, onMouseLeave, ...rest
}: MenuListProps) {
  const [active, setActive] = useState(forceActive ?? -1);
  const [submenu, setSubmenu] = useState<OpenSubmenu | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLDivElement | null)[]>([]);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const typeahead = useRef({ text: "", at: 0 });

  const enabled = entries.flatMap((entry, i) => (isMenuItem(entry) && !entry.disabled ? [i] : []));
  const showLeading = entries.some((entry) => isMenuItem(entry) && (entry.icon || entry.checked !== undefined));

  useLayoutEffect(() => {
    if (autoFocus === "first" && enabled.length > 0) setActive(enabled[0]);
    else if (autoFocus === "list") focusWithoutScroll(rootRef.current);
    // Only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (active >= 0 && forceActive === undefined) focusWithoutScroll(itemRefs.current[active]);
  }, [active, forceActive]);

  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const cancelClose = () => clearTimeout(closeTimer.current);
  const scheduleClose = () => {
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setSubmenu(null), SUBMENU_CLOSE_DELAY_MS);
  };

  function openSubmenu(index: number, focusFirst: boolean) {
    const el = itemRefs.current[index];
    if (!el || !hasSubmenu(entries[index])) return;
    cancelClose();
    setSubmenu({ index, anchor: rectOf(el), focusFirst });
  }

  function activate(index: number) {
    const entry = entries[index];
    if (!isMenuItem(entry) || entry.disabled) return;
    if (entry.onClick) {
      // Close first, then run: an item that opens something in the slot that held the menu (the
      // channel menu opening its settings dialog) must not be undone by the menu's own close.
      if (!entry.keepOpen) onClose();
      entry.onClick();
    } else if (hasSubmenu(entry)) {
      openSubmenu(index, true);
    }
  }

  function step(from: number, delta: 1 | -1): number {
    if (enabled.length === 0) return -1;
    const at = enabled.indexOf(from);
    if (at < 0) return delta === 1 ? enabled[0] : enabled[enabled.length - 1];
    return enabled[(at + delta + enabled.length) % enabled.length];
  }

  function findByTyping(char: string) {
    const now = Date.now();
    const state = typeahead.current;
    state.text = now - state.at > TYPEAHEAD_RESET_MS ? char : state.text + char;
    state.at = now;
    const query = state.text.toLowerCase();
    const order = [...enabled.filter((i) => i > active), ...enabled.filter((i) => i <= active)];
    const match = order.find((i) => (entries[i] as MenuItem).label.toLowerCase().startsWith(query));
    if (match !== undefined) setActive(match);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    let handled = true;
    switch (e.key) {
      case "ArrowDown": setActive(step(active, 1)); break;
      case "ArrowUp": setActive(step(active, -1)); break;
      case "Home": setActive(enabled[0] ?? -1); break;
      case "End": setActive(enabled[enabled.length - 1] ?? -1); break;
      case "Enter":
      case " ":
        if (active >= 0) activate(active);
        break;
      case "ArrowRight":
        if (hasSubmenu(entries[active])) openSubmenu(active, true);
        else handled = false;
        break;
      case "ArrowLeft":
        if (onBack) onBack();
        else handled = false;
        break;
      case "Tab": onClose(); break;
      default:
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) findByTyping(e.key);
        else handled = false;
    }
    if (handled) {
      e.preventDefault();
      // Submenus render inside this one in the React tree; keep their keys from moving this level.
      e.stopPropagation();
    }
  }

  return (
    <div
      {...rest}
      ref={(el) => {
        rootRef.current = el;
        if (typeof listRef === "function") listRef(el);
        else if (listRef) listRef.current = el;
      }}
      id={id}
      role="menu"
      tabIndex={-1}
      className={`ui-menu ${className ?? ""}`}
      style={style}
      onKeyDown={onKeyDown}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      onMouseEnter={onMouseEnter}
      onMouseLeave={() => {
        onMouseLeave?.();
        if (!submenu && forceActive === undefined) setActive(-1);
      }}
    >
      {entries.map((entry, i) => {
        if (!isMenuItem(entry)) {
          return entry.type === "separator"
            ? <div key={i} role="separator" className="ui-menu-separator" />
            : <div key={i} role="presentation" className="ui-menu-label">{entry.label}</div>;
        }
        const sub = hasSubmenu(entry);
        const open = submenu?.index === i;
        return (
          <div
            key={i}
            ref={(el) => {
              itemRefs.current[i] = el;
            }}
            role={entry.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
            aria-checked={entry.checked}
            aria-disabled={entry.disabled || undefined}
            aria-haspopup={sub ? "menu" : undefined}
            aria-expanded={sub ? open : undefined}
            aria-keyshortcuts={entry.shortcut}
            tabIndex={-1}
            className="ui-menu-item"
            data-active={i === active || open || undefined}
            data-danger={entry.danger || undefined}
            data-disabled={entry.disabled || undefined}
            onMouseEnter={() => {
              cancelClose();
              if (forceActive === undefined) setActive(entry.disabled ? -1 : i);
              if (sub && !entry.disabled) openSubmenu(i, false);
              else setSubmenu(null);
            }}
            onMouseLeave={() => {
              if (sub) scheduleClose();
            }}
            onClick={() => activate(i)}
          >
            {showLeading && (
              <span className="ui-menu-item-icon" aria-hidden="true">
                {entry.checked ? <Check /> : entry.checked === undefined ? entry.icon : null}
              </span>
            )}
            <span className="ui-menu-item-label">{entry.label}</span>
            {entry.shortcut && <span className="ui-menu-item-shortcut">{formatShortcut(entry.shortcut)}</span>}
            {sub && <ChevronRight className="ui-menu-item-chevron" aria-hidden="true" />}
          </div>
        );
      })}
      {submenu && renderSubmenu?.(submenu, {
        close: () => {
          setSubmenu(null);
          setActive(submenu.index);
          focusWithoutScroll(itemRefs.current[submenu.index]);
        },
        keepOpen: cancelClose,
        scheduleClose,
      })}
    </div>
  );
}
