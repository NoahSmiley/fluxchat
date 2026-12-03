import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { X } from "lucide-react";
import { IconButton } from "./IconButton.js";
import { LayerPortal } from "./internal/LayerPortal.js";
import { isTopLayer, pressDismissedALayer, pushLayer, type Layer } from "./internal/layers.js";
import { focusables, focusWithoutScroll } from "./internal/focus.js";
import { usePresence } from "./internal/presence.js";
import "./Dialog.css";

/** sm 400px, md 520px, lg 720px wide; sheet fills the window up to 1000x760 (settings). */
export type DialogSize = "sm" | "md" | "lg" | "sheet";

export interface DialogProps {
  /** Keep the Dialog mounted and drive this, so the exit can play: `<Dialog open={!!x} ...>`. */
  open: boolean;
  onClose: () => void;
  /** The heading, and the dialog's accessible name. Without one, pass aria-label. */
  title?: ReactNode;
  description?: ReactNode;
  /** The body; it scrolls when tall. */
  children?: ReactNode;
  /** Actions, right-aligned. Put the primary action last (rightmost). */
  footer?: ReactNode;
  size?: DialogSize;
  closeOnScrim?: boolean;
  closeOnEscape?: boolean;
  /** The close (X) button in the header; on by default when there is a title. */
  showClose?: boolean;
  /** Focused on open. Default: the first control in the body, then the footer, then the dialog. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Render children straight into the sheet, with no header, body or footer (custom layouts). */
  bare?: boolean;
  "aria-label"?: string;
  className?: string;
}

/**
 * A modal dialog over a scrim. Esc and a press on the scrim close it, focus is trapped inside
 * and handed back on close, and it animates in and out. Content stays frozen while it exits, so
 * it can depend on data the caller clears when closing.
 */
export function Dialog(props: DialogProps) {
  const { present, closing, ref } = usePresence<HTMLDivElement>(props.open);
  const shown = useRef(props);
  if (props.open) shown.current = props;
  if (!present) return null;
  return <DialogLayer {...shown.current} onClose={props.onClose} closing={closing} rootRef={ref} />;
}

function DialogLayer({
  onClose, closing, rootRef, title, description, children, footer, size = "md", closeOnScrim = true,
  closeOnEscape = true, showClose, initialFocus, bare = false, className, "aria-label": ariaLabel,
}: DialogProps & { closing: boolean; rootRef: RefObject<HTMLDivElement | null> }) {
  const titleId = useId();
  const descriptionId = useId();
  const sheetRef = useRef<HTMLDivElement>(null);
  /** The modal layer's container: the dialog plus anything opened from inside it (menus, selects). */
  const layerRef = useRef<HTMLDivElement>(null);
  const pressStartedOnScrim = useRef(false);
  const [returnTo] = useState(() => document.activeElement as HTMLElement | null);
  const onCloseRef = useRef(onClose);
  const settingsRef = useRef({ closeOnEscape });
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
    settingsRef.current = { closeOnEscape };
  });

  // Escape and the focus trap, for as long as the dialog is open (not while it exits).
  useEffect(() => {
    if (closing) return;
    const layer: Layer = {
      contains: (target) => !!layerRef.current?.contains(target),
      node: () => layerRef.current,
      // Always consumes Escape, so a dialog that ignores it doesn't let it close what's below.
      onEscape: () => {
        if (settingsRef.current.closeOnEscape) onCloseRef.current();
      },
    };
    const pop = pushLayer(layer);

    const onKeyDown = (e: KeyboardEvent) => {
      const sheet = sheetRef.current;
      if (e.key !== "Tab" || !sheet || !isTopLayer(layer)) return;
      const items = focusables(sheet);
      if (items.length === 0) {
        e.preventDefault();
        focusWithoutScroll(sheet);
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === sheet || !sheet.contains(active))) {
        e.preventDefault();
        focusWithoutScroll(last);
      } else if (!e.shiftKey && (active === last || !sheet.contains(active))) {
        e.preventDefault();
        focusWithoutScroll(first);
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const sheet = sheetRef.current;
      if (!sheet || !isTopLayer(layer) || layerRef.current?.contains(e.target as Node)) return;
      focusWithoutScroll(focusables(sheet)[0] ?? sheet);
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      pop();
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [closing]);

  // Focus in on open.
  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    const body = sheet.querySelector<HTMLElement>(".ui-dialog-body") ?? sheet;
    const footerEl = sheet.querySelector<HTMLElement>(".ui-dialog-footer");
    const target = initialFocus?.current ?? focusables(body)[0] ?? (footerEl && focusables(footerEl)[0]) ?? sheet;
    focusWithoutScroll(target);
    // Only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Focus back out as soon as it starts closing, or if it is unmounted while open.
  useEffect(() => {
    if (closing && returnTo?.isConnected) focusWithoutScroll(returnTo);
  }, [closing, returnTo]);
  useLayoutEffect(() => {
    const layer = layerRef.current;
    return () => {
      const focused = document.activeElement;
      if (returnTo?.isConnected && (!focused || focused === document.body || layer?.contains(focused))) focusWithoutScroll(returnTo);
    };
  }, [returnTo]);

  const state = closing ? "closed" : "open";
  return (
    <LayerPortal kind="modal" closing={closing} containerRef={layerRef}>
      <div ref={rootRef} className="ui-dialog-root">
        <div
          className="ui-dialog-scrim ui-motion"
          data-state={state}
          onPointerDown={(e) => {
            pressStartedOnScrim.current = e.target === e.currentTarget && !pressDismissedALayer(e);
          }}
          onClick={(e) => {
            // Only a press that starts and ends on the scrim: not a text selection dragged out of the sheet.
            if (closeOnScrim && pressStartedOnScrim.current && e.target === e.currentTarget) onClose();
            pressStartedOnScrim.current = false;
          }}
        />
        <div className="ui-dialog-positioner">
          <DialogPanel
            sheetRef={sheetRef}
            state={state}
            size={size}
            title={title}
            description={description}
            footer={footer}
            bare={bare}
            showClose={showClose ?? !!title}
            onClose={onClose}
            titleId={titleId}
            descriptionId={descriptionId}
            className={className}
            role="dialog"
            aria-label={ariaLabel}
          >
            {children}
          </DialogPanel>
        </div>
      </div>
    </LayerPortal>
  );
}

/**
 * The dialog sheet itself, without behavior. Dialog renders it; the showcase renders it inline to
 * show every state at once.
 */
export function DialogPanel({
  sheetRef, state = "open", size = "md", title, description, footer, children, bare = false, showClose = true,
  onClose, titleId, descriptionId, className, role, "aria-label": ariaLabel,
}: {
  sheetRef?: Ref<HTMLDivElement>;
  state?: "open" | "closed";
  size?: DialogSize;
  title?: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  bare?: boolean;
  showClose?: boolean;
  onClose?: () => void;
  titleId?: string;
  descriptionId?: string;
  className?: string;
  role?: "dialog";
  "aria-label"?: string;
}) {
  return (
    <div
      ref={sheetRef}
      role={role}
      aria-modal={role ? true : undefined}
      aria-labelledby={title && !ariaLabel ? titleId : undefined}
      aria-describedby={description ? descriptionId : undefined}
      aria-label={ariaLabel}
      tabIndex={-1}
      className={`ui-dialog ui-motion ${className ?? ""}`}
      data-size={size}
      data-state={state}
    >
      {bare ? children : (
        <>
          {(title || showClose) && (
            <div className="ui-dialog-header">
              <div className="ui-dialog-heading">
                {title && <h2 id={titleId} className="ui-dialog-title">{title}</h2>}
                {description && <p id={descriptionId} className="ui-dialog-description">{description}</p>}
              </div>
              {showClose && onClose && (
                <IconButton className="ui-dialog-close" label="Close" icon={<X />} size="sm" onClick={onClose} />
              )}
            </div>
          )}
          {children !== undefined && children !== null && <div className="ui-dialog-body">{children}</div>}
          {footer && <div className="ui-dialog-footer">{footer}</div>}
        </>
      )}
    </div>
  );
}
