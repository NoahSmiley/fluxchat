import { useState, useLayoutEffect, useRef, useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface ContextMenuItem {
  label: string;
  icon?: ReactNode;
  /** Shows a check mark slot, filled when true. */
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  /** Opens beside the item on hover. One level deep. */
  submenu?: ContextMenuEntry[];
}

export type ContextMenuEntry = ContextMenuItem | { type: "separator" };

const isItem = (entry: ContextMenuEntry | undefined): entry is ContextMenuItem => !!entry && !("type" in entry);
const hasSubmenu = (entry: ContextMenuEntry | undefined) => isItem(entry) && !!entry.submenu?.length;

const VIEWPORT_MARGIN = 8;
const SUBMENU_GAP = 4;
/** Grace period for the pointer to travel from an item to its submenu. */
const SUBMENU_CLOSE_DELAY_MS = 150;

function MenuEntries({ entries, onItemEnter, onItemLeave }: {
  entries: ContextMenuEntry[];
  onItemEnter?: (index: number, el: HTMLElement) => void;
  onItemLeave?: (index: number) => void;
}) {
  return entries.map((entry, i) => {
    if (!isItem(entry)) return <div key={i} className="context-menu-separator" />;
    return (
      <button
        key={i}
        className={`context-menu-item${entry.danger ? " danger" : ""}${hasSubmenu(entry) ? " has-submenu" : ""}`}
        disabled={entry.disabled}
        onMouseEnter={onItemEnter && ((e) => onItemEnter(i, e.currentTarget))}
        onMouseLeave={onItemLeave && (() => onItemLeave(i))}
        onClick={entry.onClick}
      >
        {entry.checked !== undefined && <span className={`context-menu-check${entry.checked ? " checked" : ""}`} />}
        {entry.icon && <span className="context-menu-icon">{entry.icon}</span>}
        {entry.label}
      </button>
    );
  });
}

/** A right-click menu at (x, y). Closes on outside click, Escape or scroll. */
export function ContextMenu({ x, y, items, onClose }: {
  x: number;
  y: number;
  items: ContextMenuEntry[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [submenu, setSubmenu] = useState<{ index: number; anchor: DOMRect } | null>(null);
  const submenuItem = submenu ? items[submenu.index] : undefined;

  // Keep the cursor at a corner, opening up and/or left when the menu would leave the screen.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    el.style.left = `${x + width <= window.innerWidth - VIEWPORT_MARGIN ? x : x - width}px`;
    el.style.top = `${y + height <= window.innerHeight - VIEWPORT_MARGIN ? y : y - height}px`;
  }, [x, y]);

  // Beside its item: on the right, else the left; shifted up if it would run off the bottom.
  useLayoutEffect(() => {
    const el = submenuRef.current;
    if (!submenu || !el) return;
    const { anchor } = submenu;
    const { width, height } = el.getBoundingClientRect();
    let left = anchor.right + SUBMENU_GAP;
    if (left + width > window.innerWidth - VIEWPORT_MARGIN) left = anchor.left - width - SUBMENU_GAP;
    let top = anchor.top;
    if (top + height > window.innerHeight - VIEWPORT_MARGIN) top = Math.max(VIEWPORT_MARGIN, window.innerHeight - VIEWPORT_MARGIN - height);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [submenu]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !submenuRef.current?.contains(target)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const cancelSubmenuClose = () => clearTimeout(closeTimer.current);
  const scheduleSubmenuClose = () => {
    closeTimer.current = setTimeout(() => setSubmenu(null), SUBMENU_CLOSE_DELAY_MS);
  };

  function enterItem(index: number, el: HTMLElement) {
    cancelSubmenuClose();
    setSubmenu(hasSubmenu(items[index]) ? { index, anchor: el.getBoundingClientRect() } : null);
  }

  function leaveItem(index: number) {
    if (hasSubmenu(items[index])) scheduleSubmenuClose();
  }

  const menuProps = {
    className: "context-menu",
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  };

  return (
    <>
      {createPortal(
        <div ref={menuRef} {...menuProps} style={{ left: x, top: y }}>
          <MenuEntries entries={items} onItemEnter={enterItem} onItemLeave={leaveItem} />
        </div>,
        document.body,
      )}
      {isItem(submenuItem) && submenuItem.submenu && createPortal(
        <div
          ref={submenuRef}
          {...menuProps}
          style={{ left: -9999, top: -9999 }}
          onMouseEnter={cancelSubmenuClose}
          onMouseLeave={scheduleSubmenuClose}
        >
          <MenuEntries entries={submenuItem.submenu} />
        </div>,
        document.body,
      )}
    </>
  );
}
