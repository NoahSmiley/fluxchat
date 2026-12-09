import { createContext, useContext, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { mergeRefs } from "./focus.js";
import { useExitGhost } from "./presence.js";
import "./LayerPortal.css";

export type LayerKind = "dropdown" | "popover" | "modal" | "toast" | "tooltip";

/** The layer container that floating content rendered inside this subtree should portal into. */
const LayerRootContext = createContext<HTMLElement | null>(null);

/**
 * Portals `children` into a fixed, full-window, pointer-transparent container at the z-index of
 * its layer (`--z-dropdown`, `--z-modal`, ...). Floating content opened from inside another layer
 * (a select in a dialog, a submenu) portals into that layer's container, so it always stacks above
 * its parent without any extra z-index values. Unmounted while open, the content still plays its
 * exit, on a clone (useExitGhost).
 */
export function LayerPortal({ kind, children, closing = false, containerRef, within }: {
  kind: LayerKind;
  children: ReactNode;
  /** The layer's container: it holds this layer's content and every layer opened from inside it. */
  containerRef?: Ref<HTMLDivElement>;
  /** True while the owner is playing its own exit, so unmounting afterwards needs no ghost. */
  closing?: boolean;
  /**
   * Open inside this layer container (null: the window's), whatever the tree around it: for
   * content rendered in one place that hangs from an element in another layer (layerHolding).
   */
  within?: HTMLElement | null;
}) {
  const context = useContext(LayerRootContext);
  const parent = within === undefined ? context : within;
  const ref = useRef<HTMLDivElement>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  useExitGhost(ref, closing);
  const [setRef] = useState(() => mergeRefs<HTMLDivElement>(ref, setContainer, containerRef));

  return createPortal(
    <div ref={setRef} className="ui-layer" data-ui-layer={kind}>
      <LayerRootContext.Provider value={container}>{children}</LayerRootContext.Provider>
    </div>,
    parent ?? document.body,
  );
}

/** The layer container `element` is in (a dialog's, a popover's), or null in the window itself. */
export function layerHolding(element: Element): HTMLElement | null {
  return element.closest<HTMLElement>(".ui-layer");
}
