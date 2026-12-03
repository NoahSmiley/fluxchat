import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Within this many px of the bottom counts as at the bottom. */
const PIN_SLOP = 4;

export interface ScrollAnchor {
  /** At the newest message (new ones keep it there). */
  atBottom: boolean;
  /** More than a screen above the bottom: worth offering a jump back. */
  far: boolean;
  scrollToBottom: (smooth?: boolean) => void;
  /** Call from the scroller's onScroll. */
  onScroll: () => void;
}

/**
 * Keeps a bottom-anchored list where the reader expects it: it opens at the newest message
 * (again whenever `resetKey` changes), stays pinned to the bottom while messages arrive or images
 * load if it was there, and holds the reading position when older messages load above. Native
 * scroll anchoring is off (overflow-anchor: none in CSS) so the browsers behave alike.
 *
 * Only the reader scrolling up unpins it. Content growing under a pinned list (an image
 * decoding a frame after the scroll that followed the last one) never does.
 */
export function useScrollAnchor({ scrollRef, contentRef, resetKey, firstId, lastId }: {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  resetKey: string;
  firstId: string | undefined;
  lastId: string | undefined;
}): ScrollAnchor {
  const pinned = useRef(true);
  const lastTop = useRef(0);
  const [state, setState] = useState({ atBottom: true, far: false });
  const snapshot = useRef({ resetKey, firstId, lastId, height: 0, top: 0 });

  const report = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    snapshot.current.height = el.scrollHeight;
    snapshot.current.top = el.scrollTop;
    lastTop.current = el.scrollTop;
    const next = { atBottom: pinned.current || distance <= PIN_SLOP, far: !pinned.current && distance > el.clientHeight };
    setState((s) => (s.atBottom === next.atBottom && s.far === next.far ? s : next));
  }, [scrollRef]);

  const stick = useCallback(() => {
    const el = scrollRef.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [scrollRef]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prev = snapshot.current;
    if (prev.resetKey !== resetKey) {
      pinned.current = true;
    } else if (firstId !== prev.firstId && lastId === prev.lastId && !pinned.current) {
      // Older messages loaded above: keep what you were reading where it was.
      el.scrollTop = prev.top + (el.scrollHeight - prev.height);
    }
    stick();
    snapshot.current = { resetKey, firstId, lastId, height: el.scrollHeight, top: el.scrollTop };
    report();
  }, [scrollRef, resetKey, firstId, lastId, stick, report]);

  /** Moved up since we last looked (the reader, or a scrollIntoView): unpin. Back at the bottom: pin. */
  const notice = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (el.scrollTop < lastTop.current - 1) pinned.current = distance <= PIN_SLOP;
    else if (distance <= PIN_SLOP) pinned.current = true;
  }, [scrollRef]);

  // Images loading, reactions, edits, a resized window: stay pinned if pinned. A scroll made
  // in the same frame (bringing an edited message into view) may not have reported yet, so
  // look at the position first.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      notice();
      stick();
      report();
    });
    observer.observe(content);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRef, contentRef, notice, stick, report]);

  const onScroll = useCallback(() => {
    notice();
    report();
  }, [notice, report]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    pinned.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    report();
  }, [scrollRef, report]);

  return { ...state, scrollToBottom, onScroll };
}
