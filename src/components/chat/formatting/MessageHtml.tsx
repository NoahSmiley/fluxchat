import { createElement, memo, useCallback, useMemo } from "react";
import { restoreSpoilers } from "./spoilers.js";

/**
 * Message text as the renderer drew it (renderMessage), set once per text. React draws
 * `dangerouslySetInnerHTML` again whenever its object is new, so a parent drawn again on hover
 * would replace the text under the pointer: a masked link's click would never land (pressed on one
 * element, released on its replacement) and revealed spoilers would hide again. Every place that
 * shows message text outside the row's own body (forwards, the pins list, poll questions) uses
 * this, as MessageRow does for the body. With `messageId`, spoilers revealed before are revealed
 * again when it is drawn.
 */
export const MessageHtml = memo(function MessageHtml({ html, messageId, as = "span", className }: {
  html: string;
  messageId?: string;
  as?: "span" | "div";
  className?: string;
}) {
  const inner = useMemo(() => ({ __html: html }), [html]);
  const restore = useCallback((el: HTMLElement | null) => {
    if (el && html && messageId) restoreSpoilers(el, messageId);
  }, [html, messageId]);
  return createElement(as, { ref: restore, className, dangerouslySetInnerHTML: inner });
});
