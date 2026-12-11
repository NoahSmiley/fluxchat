import {
  Children, cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type FocusEvent, type PointerEvent as ReactPointerEvent, type ReactElement, type ReactNode, type Ref,
} from "react";
import { LayerPortal } from "./internal/LayerPortal.js";
import { mergeRefs } from "./internal/focus.js";
import { originOf, placeFloating, rectOf, type Align, type Placement, type Side } from "./internal/position.js";
import { formatShortcut } from "./shortcut.js";
import "./Tooltip.css";

const OPEN_DELAY_MS = 500;
/** Once a tooltip has shown, moving to the next control shows its tooltip at once for this long. */
const WARM_MS = 400;
let warmUntil = 0;

interface TriggerProps {
  ref?: Ref<HTMLElement>;
  onPointerEnter?: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave?: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void;
  onFocus?: (e: FocusEvent<HTMLElement>) => void;
  onBlur?: (e: FocusEvent<HTMLElement>) => void;
  "aria-describedby"?: string;
}

export interface TooltipProps {
  content: ReactNode;
  /** One element that accepts a ref and pointer/focus handlers (a button, a link). */
  children: ReactElement;
  side?: Side;
  align?: Align;
  /** Shown after the text, formatted for the platform: "Mod+K" reads ⌘K on macOS. */
  shortcut?: string;
  delay?: number;
  /**
   * Link the tooltip to the trigger with aria-describedby. Off when the tooltip only repeats the
   * trigger's aria-label (icon buttons), so screen readers don't hear it twice.
   */
  describe?: boolean;
}

/** A label that appears on hover (after a short delay) and on keyboard focus. */
export function Tooltip({
  content, children, side = "top", align = "center", shortcut, delay = OPEN_DELAY_MS, describe = true,
}: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** A press hides the tooltip until the pointer leaves, so it doesn't cover what was clicked. */
  const suppressed = useRef(false);

  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setOpen((wasOpen) => {
      if (wasOpen) warmUntil = Date.now() + WARM_MS;
      return false;
    });
  }, []);

  const show = useCallback((immediate: boolean) => {
    clearTimeout(timer.current);
    if (suppressed.current) return;
    if (immediate || Date.now() < warmUntil) setOpen(true);
    else timer.current = setTimeout(() => setOpen(true), delay);
  }, [delay]);

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, [open, hide]);

  const child = Children.only(children) as ReactElement<TriggerProps>;
  const props = child.props;
  const visible = !!content && open;
  const describedBy = [props["aria-describedby"], visible && describe ? id : undefined].filter(Boolean).join(" ") || undefined;

  const trigger = cloneElement(child, {
    ref: mergeRefs(props.ref, setAnchor),
    "aria-describedby": describedBy,
    onPointerEnter: (e) => {
      props.onPointerEnter?.(e);
      if (e.pointerType !== "touch") show(false);
    },
    onPointerLeave: (e) => {
      props.onPointerLeave?.(e);
      suppressed.current = false;
      hide();
    },
    onPointerDown: (e) => {
      props.onPointerDown?.(e);
      suppressed.current = true;
      hide();
    },
    onFocus: (e) => {
      props.onFocus?.(e);
      if (e.currentTarget.matches(":focus-visible")) show(true);
    },
    onBlur: (e) => {
      props.onBlur?.(e);
      hide();
    },
  });

  return (
    <>
      {trigger}
      {visible && anchor && (
        <TooltipBubble id={id} anchor={anchor} side={side} align={align} content={content} shortcut={shortcut} />
      )}
    </>
  );
}

/**
 * The tooltip bubble alone, beside `anchor`. Tooltip renders it; use it directly only for targets
 * that are not React elements (emoji images inside rendered message HTML), with your own delay.
 */
export function TooltipBubble({ id, anchor, side, align, content, shortcut }: {
  id: string;
  anchor: HTMLElement;
  side: Side;
  align: Align;
  content: ReactNode;
  shortcut?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<(Placement & { origin: string }) | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = rectOf(anchor);
    const size = { width: el.offsetWidth, height: el.offsetHeight };
    const placed = placeFloating(rect, size, { side, align, offset: 6 });
    setPlacement({ ...placed, origin: originOf(rect, placed, size) });
  }, [anchor, side, align, content, shortcut]);

  return (
    <LayerPortal kind="tooltip">
      <div
        ref={ref}
        id={id}
        role="tooltip"
        className="ui-tooltip ui-motion"
        data-state="open"
        data-side={placement?.side ?? side}
        style={placement ? { left: placement.left, top: placement.top, transformOrigin: placement.origin } : { left: 0, top: 0, visibility: "hidden" }}
      >
        <span className="ui-tooltip-text">{content}</span>
        {shortcut && <span className="ui-tooltip-shortcut">{formatShortcut(shortcut)}</span>}
      </div>
    </LayerPortal>
  );
}
