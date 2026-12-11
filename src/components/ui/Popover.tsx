import {
  Children, cloneElement, useEffect, useId, useLayoutEffect, useRef, useState,
  type HTMLAttributes, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode, type Ref, type RefObject,
} from "react";
import { LayerPortal, layerHolding } from "./internal/LayerPortal.js";
import { pushLayer } from "./internal/layers.js";
import { focusables, focusWithoutScroll, mergeRefs } from "./internal/focus.js";
import { rectOf, type Align, type Rect, type Side } from "./internal/position.js";
import { usePresence } from "./internal/presence.js";
import { floatingStyle, useFloating } from "./internal/useFloating.js";
import "./Popover.css";

export interface PopoverProps {
  /** Controlled open state. Omit it (and pass a trigger) to let the popover manage itself. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The element that toggles it; gets aria-expanded and aria-controls. */
  trigger?: ReactElement;
  /** Where to open when there is no trigger: an element, or a rect such as a pointer position. */
  anchor?: HTMLElement | Rect | null;
  side?: Side;
  align?: Align;
  offset?: number;
  children: ReactNode;
  /** Names the panel (role="dialog") for screen readers. */
  "aria-label"?: string;
  /**
   * On open, focus the panel itself (default) or its first control. "none" leaves focus where it
   * is, for a popover driven by a field the user keeps typing in (search, autocomplete).
   */
  autoFocus?: "panel" | "first" | "none";
  /**
   * Presses on the anchor element count as inside the popover, so they don't dismiss it (a field
   * that drives the popover). Only applies to an element anchor.
   */
  anchorInside?: boolean;
  /** No inner padding, for content that runs to the edges (a banner, a list). */
  flush?: boolean;
  /**
   * Open in the layer that holds the anchor element (a dialog, another popover) rather than the
   * one the Popover is rendered in: one popover rendered at the app's root can then hang from
   * anything, stacked above it and counted inside it. Only applies to an element anchor.
   */
  anchorLayer?: boolean;
  className?: string;
  /** Pointer handlers on the panel, for a popover that opens and closes as it is pointed at. */
  panelPointer?: Pick<HTMLAttributes<HTMLDivElement>, "onPointerEnter" | "onPointerLeave" | "onPointerDown">;
}

interface TriggerProps {
  ref?: Ref<HTMLElement>;
  onClick?: (e: ReactMouseEvent<HTMLElement>) => void;
}

/**
 * A floating panel anchored to a trigger or an element: profile cards, pickers, details. Closes on
 * Escape and on a press outside it (the trigger toggles it), and follows its anchor while open.
 */
export function Popover({ open: openProp, onOpenChange, trigger, anchor, ...rest }: PopoverProps) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const open = openProp ?? uncontrolled;
  const [triggerEl, setTriggerEl] = useState<HTMLElement | null>(null);
  const { present, closing, ref } = usePresence<HTMLDivElement>(open);
  const id = useId();

  const setOpen = (next: boolean) => {
    if (openProp === undefined) setUncontrolled(next);
    onOpenChange?.(next);
  };

  let triggerNode: ReactElement | null = null;
  if (trigger) {
    const child = Children.only(trigger) as ReactElement<TriggerProps>;
    triggerNode = cloneElement(child, {
      ref: mergeRefs(child.props.ref, setTriggerEl),
      "aria-haspopup": "dialog",
      "aria-expanded": open,
      "aria-controls": open ? id : undefined,
      onClick: (e: ReactMouseEvent<HTMLElement>) => {
        child.props.onClick?.(e);
        setOpen(!open);
      },
    } as Partial<TriggerProps>);
  }

  const anchorSource = anchor ?? triggerEl;
  return (
    <>
      {triggerNode}
      {present && anchorSource && (
        <PopoverPanel
          {...rest}
          id={id}
          anchor={anchorSource}
          trigger={triggerEl}
          closing={closing}
          panelRef={ref}
          onDismiss={() => setOpen(false)}
        />
      )}
    </>
  );
}

function PopoverPanel({
  id, anchor, trigger, closing, panelRef, onDismiss, side = "bottom", align = "start", offset = 6, children,
  autoFocus = "panel", anchorInside = false, flush = false, anchorLayer = false, className, panelPointer, "aria-label": ariaLabel,
}: Omit<PopoverProps, "open" | "onOpenChange" | "trigger" | "anchor"> & {
  id: string;
  anchor: HTMLElement | Rect;
  trigger: HTMLElement | null;
  closing: boolean;
  panelRef: RefObject<HTMLDivElement | null>;
  onDismiss: () => void;
}) {
  const getAnchor = () => (anchor instanceof Element ? rectOf(anchor) : anchor);
  const placement = useFloating(panelRef, getAnchor, { side, align, offset, track: true }, anchor);
  const [returnTo] = useState(() => document.activeElement as HTMLElement | null);
  const onDismissRef = useRef(onDismiss);
  const insideAnchorRef = useRef<Element | null>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const shown = useRef(children);
  if (!closing) shown.current = children;
  useLayoutEffect(() => {
    onDismissRef.current = onDismiss;
    insideAnchorRef.current = anchorInside && anchor instanceof Element ? anchor : null;
  });

  useEffect(() => {
    if (closing) return;
    return pushLayer({
      contains: (target) => !!layerRef.current?.contains(target) || !!trigger?.contains(target)
        || !!insideAnchorRef.current?.contains(target),
      node: () => layerRef.current,
      onEscape: () => onDismissRef.current(),
      onOutsidePress: () => onDismissRef.current(),
    });
  }, [closing, trigger]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || autoFocus === "none") return;
    focusWithoutScroll(autoFocus === "first" ? (focusables(panel)[0] ?? panel) : panel);
    // Only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Give focus back when it closes with focus inside (Escape, a button in the panel).
  useEffect(() => {
    const panel = panelRef.current;
    if (!closing || !panel) return;
    const focused = document.activeElement;
    if (!focused || focused === document.body || panel.contains(focused)) focusWithoutScroll(trigger ?? returnTo);
  }, [closing, panelRef, trigger, returnTo]);

  return (
    <LayerPortal
      kind="popover"
      closing={closing}
      containerRef={layerRef}
      within={anchorLayer && anchor instanceof Element ? layerHolding(anchor) : undefined}
    >
      <div
        ref={panelRef}
        id={id}
        role="dialog"
        aria-label={ariaLabel}
        tabIndex={-1}
        className={`ui-popover ui-motion ${className ?? ""}`}
        data-side={placement?.side ?? side}
        data-state={closing ? "closed" : "open"}
        data-flush={flush || undefined}
        {...panelPointer}
        style={floatingStyle(placement)}
      >
        {shown.current}
      </div>
    </LayerPortal>
  );
}
