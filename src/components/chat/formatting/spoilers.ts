/**
 * Spoilers: hidden until someone reveals one (a click, or Enter or Space on it), each on its own.
 * What was revealed is kept for the session by message, the spoiler's number in it and what it
 * says, because the lists unmount rows out of view and draw them again from the message's HTML: a
 * row coming back, or the same message in search results, shows them revealed (restoreSpoilers).
 * An edit that changes a spoiler hides it again; one that leaves it as it was doesn't.
 */

const revealed = new Set<string>();
const keyOf = (messageId: string, spoiler: HTMLElement) => `${messageId}:${spoiler.dataset.spoiler}:${spoiler.textContent}`;
const messageOf = (spoiler: HTMLElement) => spoiler.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;

/** Shows one spoiler's text: no longer a button, and out of the tab order (focus stays on it). */
function show(spoiler: HTMLElement) {
  spoiler.dataset.revealed = "";
  spoiler.removeAttribute("role");
  spoiler.removeAttribute("aria-label");
  spoiler.removeAttribute("aria-expanded");
  spoiler.tabIndex = -1;
}

/** Reveals a spoiler, and the same one wherever else its message shows. */
export function revealSpoiler(spoiler: HTMLElement) {
  const messageId = messageOf(spoiler);
  show(spoiler);
  if (!messageId || spoiler.dataset.spoiler === undefined) return;
  const key = keyOf(messageId, spoiler);
  revealed.add(key);
  for (const other of document.querySelectorAll<HTMLElement>(".msg-spoiler:not([data-revealed])")) {
    if (messageOf(other) === messageId && keyOf(messageId, other) === key) show(other);
  }
}

/** Reveals again what was revealed in a message's freshly drawn text (`root`). */
export function restoreSpoilers(root: HTMLElement, messageId: string) {
  if (revealed.size === 0) return;
  for (const spoiler of root.querySelectorAll<HTMLElement>(".msg-spoiler:not([data-revealed])")) {
    if (revealed.has(keyOf(messageId, spoiler))) show(spoiler);
  }
}
