import {
  Children, cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactElement, type Ref,
} from "react";
import { LayerPortal } from "./internal/LayerPortal.js";
import { pushLayer } from "./internal/layers.js";
import { focusWithoutScroll, mergeRefs } from "./internal/focus.js";
import { pointRect, rectOf, type Align, type Rect, type Side } from "./internal/position.js";
import { floatingStyle, useFloating } from "./internal/useFloating.js";
import { isMenuItem, MenuList, type MenuEntry } from "./MenuList.js";
import "./Menu.css";

export { MenuList, type MenuEntry, type MenuItem } from "./MenuList.js";
/** The entry type ContextMenu has always taken. */
export type ContextMenuEntry = MenuEntry;

interface FloatingMenuProps {
  entries: MenuEntry[];
  anchor: Rect;
  side: Side;
  align: Align;
  offset?: number;
  alignOffset?: number;
  onClose: () => void;
  onBack?: () => void;
  autoFocus: "first" | "list" | "none";
  /** Also "inside" this menu for outside-press purposes (the button that opened it). */
  trigger?: HTMLElement | null;
  id?: string;
  "aria-label"?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

/** A menu panel in its own layer: placed beside the anchor, dismissed by Escape or an outside press. */
function FloatingMenu({
  entries, anchor, side, align, offset = 4, alignOffset = 0, onClose, onBack, autoFocus, trigger, id,
  onMouseEnter, onMouseLeave, "aria-label": ariaLabel,
}: FloatingMenuProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const placement = useFloating(listRef, () => anchor, { side, align, offset, alignOffset }, `${anchor.left},${anchor.top}`);
  const isSubmenu = !!onBack;
  const onCloseRef = useRef(onClose);
  const onBackRef = useRef(onBack);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
    onBackRef.current = onBack;
  });

  useEffect(() => {
    return pushLayer({
      contains: (target) => !!layerRef.current?.contains(target) || !!trigger?.contains(target),
      node: () => layerRef.current,
      onEscape: () => (onBackRef.current ?? onCloseRef.current)(),
      onOutsidePress: () => (isSubmenu ? onBackRef.current?.() : onCloseRef.current()),
    });
  }, [trigger, isSubmenu]);

  // A menu belongs to the moment it opened: scrolling the page or resizing the window closes it.
  useEffect(() => {
    if (isSubmenu) return;
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Element && e.target.closest(".ui-menu"))) onCloseRef.current();
    };
    const close = () => onCloseRef.current();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [isSubmenu]);

  // Hand focus back to where it was when the menu closes from inside (Escape, an item). Read during
  // render: the list's own effect has already moved focus by the time this component's effects run.
  const [returnTo] = useState(() => document.activeElement as HTMLElement | null);
  useLayoutEffect(() => {
    const list = listRef.current;
    return () => {
      const focused = document.activeElement;
      if (isSubmenu || !returnTo?.isConnected) return;
      if (!focused || focused === document.body || list?.contains(focused)) focusWithoutScroll(returnTo);
    };
  }, [isSubmenu, returnTo]);

  return (
    <LayerPortal kind="dropdown" containerRef={layerRef}>
      <MenuList
        listRef={listRef}
        id={id}
        entries={entries}
        onClose={onClose}
        onBack={onBack}
        autoFocus={autoFocus}
        className="ui-motion"
        data-side={placement?.side ?? side}
        data-state="open"
        style={floatingStyle(placement)}
        aria-label={ariaLabel}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        renderSubmenu={(submenu, controls) => {
          const item = entries[submenu.index];
          if (!isMenuItem(item) || !item.submenu) return null;
          return (
            <FloatingMenu
              entries={item.submenu}
              anchor={submenu.anchor}
              side="right"
              align="start"
              offset={2}
              alignOffset={-5}
              onClose={onClose}
              onBack={controls.close}
              autoFocus={submenu.focusFirst ? "first" : "none"}
              aria-label={item.label}
              onMouseEnter={controls.keepOpen}
              onMouseLeave={controls.scheduleClose}
            />
          );
        }}
      />
    </LayerPortal>
  );
}

/**
 * A right-click menu at (x, y). Closes on Escape, an outside press, scroll or resize; an item
 * closes it after running (unless keepOpen). Render it conditionally: `{menu && <ContextMenu/>}`.
 */
export function ContextMenu({ x, y, items, onClose, "aria-label": ariaLabel }: {
  x: number;
  y: number;
  items: MenuEntry[];
  onClose: () => void;
  "aria-label"?: string;
}) {
  return (
    <FloatingMenu
      entries={items}
      anchor={pointRect(x, y)}
      side="bottom"
      align="start"
      offset={0}
      onClose={onClose}
      autoFocus="list"
      aria-label={ariaLabel}
    />
  );
}

interface TriggerProps {
  ref?: Ref<HTMLElement>;
  onClick?: (e: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLElement>) => void;
}

/**
 * A menu that opens from a button (a "more" IconButton). The trigger gets aria-haspopup and
 * aria-expanded; ArrowDown/ArrowUp or Enter on it opens the menu with the first item focused.
 */
export function DropdownMenu({ trigger, items, side = "bottom", align = "start", "aria-label": ariaLabel }: {
  /** One element that accepts a ref and onClick (a Button or IconButton). */
  trigger: ReactElement;
  items: MenuEntry[];
  side?: Side;
  align?: Align;
  "aria-label"?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState<{ focusFirst: boolean } | null>(null);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const close = useCallback(() => setOpen(null), []);

  const child = Children.only(trigger) as ReactElement<TriggerProps>;
  const props = child.props;
  const triggerEl = cloneElement(child, {
    ref: mergeRefs(props.ref, setAnchorEl),
    "aria-haspopup": "menu",
    "aria-expanded": !!open,
    "aria-controls": open ? id : undefined,
    onClick: (e: ReactMouseEvent<HTMLElement>) => {
      props.onClick?.(e);
      // detail 0: activated from the keyboard (Enter/Space), so focus the first item.
      setOpen((current) => (current ? null : { focusFirst: e.detail === 0 }));
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      props.onKeyDown?.(e);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setOpen({ focusFirst: true });
      }
    },
  } as Partial<TriggerProps>);

  return (
    <>
      {triggerEl}
      {open && anchorEl && (
        <FloatingMenu
          id={id}
          entries={items}
          anchor={rectOf(anchorEl)}
          side={side}
          align={align}
          onClose={close}
          autoFocus={open.focusFirst ? "first" : "list"}
          trigger={anchorEl}
          aria-label={ariaLabel}
        />
      )}
    </>
  );
}
