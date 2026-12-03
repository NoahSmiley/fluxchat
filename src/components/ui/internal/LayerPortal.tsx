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
 * its parent without any extra z-index values.
 *
 * `ghost` gives the content its exit animation when the parent unmounts it while it is open.
 */
export function LayerPortal({ kind, children, ghost = true, closing = false, containerRef }: {
  kind: LayerKind;
  children: ReactNode;
  /** The layer's container: it holds this layer's content and every layer opened from inside it. */
  containerRef?: Ref<HTMLDivElement>;
  /** Play the exit on a clone when unmounted while open (see useExitGhost). */
  ghost?: boolean;
  /** True while the owner is playing its own exit, so unmounting afterwards needs no ghost. */
  closing?: boolean;
}) {
  const parent = useContext(LayerRootContext);
  const ref = useRef<HTMLDivElement>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  useExitGhost(ref, !ghost || closing);
  const [setRef] = useState(() => mergeRefs<HTMLDivElement>(ref, setContainer, containerRef));

  return createPortal(
    <div ref={setRef} className="ui-layer" data-ui-layer={kind}>
      <LayerRootContext.Provider value={container}>{children}</LayerRootContext.Provider>
    </div>,
    parent ?? document.body,
  );
}
