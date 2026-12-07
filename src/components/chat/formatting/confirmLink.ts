/**
 * A masked link ([text](url)) shows text instead of its address, so it never opens directly:
 * the window's guard (MessageGuard.tsx) asks first, showing the whole address. A click, Enter, a
 * middle click and the message menu's Open link all come through here.
 */

let pending: string | null = null;
const listeners = new Set<() => void>();

function changed(next: string | null) {
  pending = next;
  for (const listener of listeners) listener();
}

/** Asks whether to open `href` (the guard's dialog shows it and opens it on Open). */
export function confirmLink(href: string) {
  changed(href);
}

/** The question is answered (or dismissed). */
export function closeLinkConfirmation() {
  changed(null);
}

/** The address waiting for an answer, if any. */
export const pendingLink = () => pending;

export function subscribeLink(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The link under a right-click, for the message menu: its address, and whether it is masked (opening it asks). */
export function linkAt(target: Element): { link: string | null; linkMasked: boolean } {
  const anchor = target.closest("a");
  return { link: anchor?.href ?? null, linkMasked: !!anchor?.hasAttribute("data-masked-link") };
}
