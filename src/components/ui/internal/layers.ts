/**
 * The open dismissable layers (dialogs, menus, popovers, listboxes).
 *
 * One document listener routes Escape and outside presses, so only the topmost layer reacts:
 * Escape in a menu opened inside a dialog closes the menu and leaves the dialog open, and a press
 * inside a submenu doesn't count as "outside" its parent menu.
 */
export interface Layer {
  /** True when `target` is part of this layer (its container, and usually its trigger). */
  contains: (target: Node) => boolean;
  /** The layer's container, so layers nested inside another always rank above it. */
  node?: () => Node | null;
  /** Escape while this is the topmost layer with a handler. Omit to let Escape pass through. */
  onEscape?: (event: KeyboardEvent) => void;
  /** A press outside this layer and every layer above it. */
  onOutsidePress?: (event: PointerEvent) => void;
}

/** In the order the layers opened. */
const opened: Layer[] = [];
/** Presses that dismissed a layer, so a scrim under it doesn't also act on the same press. */
const dismissingPresses = new WeakSet<Event>();

/**
 * Bottom to top: the order they opened, except that a layer nested inside another (a menu in a
 * dialog) is always above it. Worked out when needed rather than on open, because a layer that
 * opens together with its parent registers first (effects run child-first) and only moves into
 * the parent's container once that exists.
 */
function ordered(): Layer[] {
  const list = [...opened];
  for (let pass = 0; pass < list.length * list.length; pass++) {
    let moved = false;
    for (let i = 0; i < list.length && !moved; i++) {
      const node = list[i].node?.();
      if (!node) continue;
      for (let j = list.length - 1; j > i; j--) {
        if (!list[j].contains(node)) continue;
        list.splice(j + 1, 0, list[i]);
        list.splice(i, 1);
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }
  return list;
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.isComposing) return;
  const stack = ordered();
  for (let i = stack.length - 1; i >= 0; i--) {
    const { onEscape } = stack[i];
    if (!onEscape) continue;
    event.preventDefault();
    event.stopPropagation();
    onEscape(event);
    return;
  }
}

function onPointerDown(event: PointerEvent) {
  const target = event.target as Node;
  const stack = ordered();
  let inside = -1;
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].contains(target)) {
      inside = i;
      break;
    }
  }
  for (const layer of stack.slice(inside + 1).reverse()) {
    if (!layer.onOutsidePress) continue;
    dismissingPresses.add(event);
    layer.onOutsidePress(event);
  }
}

/** Opens a layer; returns the function that removes it. */
export function pushLayer(layer: Layer): () => void {
  if (opened.length === 0) {
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
  }
  opened.push(layer);
  return () => {
    const index = opened.indexOf(layer);
    if (index >= 0) opened.splice(index, 1);
    if (opened.length === 0) {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    }
  };
}

export function isTopLayer(layer: Layer): boolean {
  const stack = ordered();
  return stack[stack.length - 1] === layer;
}

/** True when this press already closed a menu or popover above the element that received it. */
export function pressDismissedALayer(event: Event | { nativeEvent: Event }): boolean {
  return dismissingPresses.has("nativeEvent" in event ? event.nativeEvent : event);
}
