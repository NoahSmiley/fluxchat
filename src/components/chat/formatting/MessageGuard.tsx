import { useEffect, useId, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { Button, Dialog, TooltipBubble } from "@/components/ui/index.js";
import { openExternal } from "@/lib/tauri.js";
import { closeLinkConfirmation, confirmLink, pendingLink, subscribeLink } from "./confirmLink.js";
import { revealSpoiler } from "./spoilers.js";
import "./MessageGuard.css";

const TIP_DELAY_MS = 500;

const maskedLinkOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLAnchorElement>("a[data-masked-link]") : null);
const hiddenSpoilerOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>(".msg-spoiler:not([data-revealed])") : null);

/** The address in the dialog: its host set apart, then the whole of it, wrapped, never cut. */
function LinkAddress({ href }: { href: string }) {
  let host = href;
  try {
    host = new URL(href).host;
  } catch {
    // Not reachable: masked links are checked web addresses.
  }
  return (
    <div className="msg-link-confirm">
      <span className="msg-link-confirm-host">{host}</span>
      <span className="msg-link-confirm-url">{href}</span>
    </div>
  );
}

/**
 * Message text behaves the same wherever it shows (the list, search results, and anything else
 * that draws message HTML), through one guard for the whole window that hears every press before
 * anything else does:
 * - A masked link never opens from a click, Enter or a middle click: the dialog shows where it
 *   goes first, and Open sends exactly that address to the system browser. The links carry no
 *   target, so the shell's own link handler leaves them alone, and the webview never follows them.
 * - Pointing at one, or reaching it from the keyboard, shows its whole address.
 * - A hidden spoiler reveals on a click (which never reaches a link inside it), or on Enter or
 *   Space when it has focus.
 */
export function MessageGuard() {
  const href = useSyncExternalStore(subscribeLink, pendingLink);
  const [tip, setTip] = useState<HTMLAnchorElement | null>(null);
  const tipId = useId();

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over: HTMLAnchorElement | null = null;
    const hideTip = () => {
      clearTimeout(timer);
      over = null;
      setTip(null);
    };
    const showTip = (link: HTMLAnchorElement, delay: number) => {
      if (link === over) return;
      clearTimeout(timer);
      over = link;
      setTip(null);
      timer = setTimeout(() => setTip(link), delay);
    };

    const onClick = (e: MouseEvent) => {
      const spoiler = hiddenSpoilerOf(e.target);
      const link = spoiler ? null : maskedLinkOf(e.target);
      if (!spoiler && !link) return;
      e.preventDefault();
      e.stopPropagation();
      if (spoiler) {
        revealSpoiler(spoiler);
        return;
      }
      hideTip();
      confirmLink(link!.href);
    };
    const onAuxClick = (e: MouseEvent) => {
      if (e.button !== 1) return;
      const link = maskedLinkOf(e.target);
      if (!link) return;
      e.preventDefault();
      e.stopPropagation();
      if (!hiddenSpoilerOf(e.target)) confirmLink(link.href);
    };
    // No autoscroll from a middle press on one, and no dragging its address out.
    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 1 && maskedLinkOf(e.target)) e.preventDefault();
    };
    const onDragStart = (e: DragEvent) => {
      if (maskedLinkOf(e.target)) e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const spoiler = hiddenSpoilerOf(e.target);
      if (!spoiler || spoiler !== e.target) return;
      e.preventDefault();
      e.stopPropagation();
      revealSpoiler(spoiler);
    };
    const onMouseOver = (e: MouseEvent) => {
      // An emoji in a link's text names itself instead (the list's emoji tooltip).
      const link = e.target instanceof HTMLImageElement ? null : maskedLinkOf(e.target);
      if (link) showTip(link, TIP_DELAY_MS);
      else if (over) hideTip();
    };
    const onMouseOut = (e: MouseEvent) => {
      if (!e.relatedTarget && over) hideTip();
    };
    const onFocusIn = (e: FocusEvent) => {
      const link = maskedLinkOf(e.target);
      if (link && link === e.target && link.matches(":focus-visible")) showTip(link, 0);
    };
    const onFocusOut = (e: FocusEvent) => {
      if (over && e.target === over) hideTip();
    };
    const onWindowBlur = (e: Event) => {
      if (e.target === window) hideTip();
    };

    const listeners: [string, EventListener][] = [
      ["click", onClick as EventListener], ["auxclick", onAuxClick as EventListener], ["mousedown", onMouseDown as EventListener],
      ["dragstart", onDragStart as EventListener], ["keydown", onKeyDown as EventListener], ["mouseover", onMouseOver as EventListener],
      ["mouseout", onMouseOut as EventListener], ["focusin", onFocusIn as EventListener], ["focusout", onFocusOut as EventListener],
      ["scroll", hideTip], ["blur", onWindowBlur],
    ];
    for (const [type, listener] of listeners) window.addEventListener(type, listener, true);
    return () => {
      clearTimeout(timer);
      for (const [type, listener] of listeners) window.removeEventListener(type, listener, true);
    };
  }, []);

  // The tooltip describes the link while it shows.
  useLayoutEffect(() => {
    if (!tip) return;
    tip.setAttribute("aria-describedby", tipId);
    return () => tip.removeAttribute("aria-describedby");
  }, [tip, tipId]);

  const open = () => {
    if (href) void openExternal(href);
    closeLinkConfirmation();
  };

  return (
    <>
      {tip?.isConnected && (
        <TooltipBubble id={tipId} anchor={tip} side="top" align="center" content={<span className="msg-link-tip">{tip.href}</span>} />
      )}
      <Dialog
        open={href !== null}
        onClose={closeLinkConfirmation}
        size="sm"
        title="Open link"
        footer={(
          <>
            <Button variant="ghost" onClick={closeLinkConfirmation}>Cancel</Button>
            <Button variant="primary" onClick={open}>Open</Button>
          </>
        )}
      >
        {href && <LinkAddress href={href} />}
      </Dialog>
    </>
  );
}
