import { useCallback, useEffect, useRef, useState } from "react";

const OPEN_DELAY_MS = 450;

export interface EmojiTip {
  anchor: HTMLElement;
  src: string;
  label: string;
  subtitle: string;
}

/** Hover info for an emoji <img> inside a message body, or null for anything else. */
function tipFor(target: HTMLElement): EmojiTip | null {
  if (!(target instanceof HTMLImageElement) || !target.closest(".msg-body")) return null;
  if (target.classList.contains("custom-emoji")) {
    return { anchor: target, src: target.src, label: target.alt, subtitle: `Custom emoji from ${target.dataset.uploader ?? "someone"}` };
  }
  if (target.classList.contains("emoji")) {
    return { anchor: target, src: target.src, label: target.dataset.emojiId ?? target.alt, subtitle: "Standard emoji" };
  }
  return null;
}

/**
 * Names an emoji in a message after a short hover: the emoji are images inside rendered HTML, so
 * this watches pointer movement over the list instead of wrapping each in a Tooltip.
 */
export function useEmojiTooltip() {
  const [tip, setTip] = useState<EmojiTip | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const over = useRef<HTMLElement | null>(null);

  const hide = useCallback(() => {
    clearTimeout(timer.current);
    over.current = null;
    setTip(null);
  }, []);

  const onMouseOver = useCallback((target: HTMLElement) => {
    if (target === over.current) return;
    over.current = target;
    clearTimeout(timer.current);
    const next = tipFor(target);
    if (!next) {
      setTip(null);
      return;
    }
    timer.current = setTimeout(() => setTip(next), OPEN_DELAY_MS);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  return { tip, onMouseOver, hide };
}
