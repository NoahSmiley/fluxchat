import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ItemState } from "@/components/AnimatedList.js";
import { DURATION } from "@/lib/motion.js";
import { glideFlow } from "@/lib/glideFlow.js";

/** How long the list keeps a toast that is leaving: past its slide out (src/lib/glideFlow.ts). */
export const TOAST_EXIT_MS = DURATION.enter;

let viewport: HTMLElement | null = null;

/**
 * The one corner every toast stacks in (bottom right, clear of the rail), on the toast layer.
 * Created on first use, so the update toast and room toasts share it wherever they render. Toasts
 * come and go the way the sidebar's rooms do (flow mode, counted from the corner the stack grows
 * from): a new one slides in from the right edge, one that closes slides back out there, and the
 * rest slide over its place.
 */
function toastViewport(): HTMLElement {
  if (!viewport || !viewport.isConnected) {
    viewport = document.createElement("section");
    viewport.className = "toast-viewport";
    viewport.dataset.uiLayer = "toast";
    viewport.setAttribute("aria-label", "Notifications");
    document.body.appendChild(viewport);
    glideFlow(viewport, { anchor: "end", motion: "edge" });
  }
  return viewport;
}

/** Renders toasts into the shared viewport. */
export function ToastPortal({ children }: { children: ReactNode }) {
  return createPortal(children, toastViewport());
}

/**
 * A notice with an icon, a line of text and its actions. Pass the list state from AnimatedList.
 * `step` names what it says: when it moves on to the next thing to say (an update downloading,
 * then ready), the new words rise into the toast where the old ones were.
 */
export function Toast({ icon, title, description, actions, state = "idle", step }: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  state?: ItemState;
  step?: string;
}) {
  const [shown, setShown] = useState({ step, turns: 0 });
  if (shown.step !== step) setShown({ step, turns: shown.turns + 1 });
  const moved = shown.turns > 0 || undefined;
  return (
    <div className="toast" role="status" data-glide="" data-state={state}>
      {icon && <span key={`icon-${shown.turns}`} className="toast-icon" aria-hidden="true" data-step={moved}>{icon}</span>}
      <div key={`body-${shown.turns}`} className="toast-body" data-step={moved}>
        <p className="toast-title">{title}</p>
        {description && <p className="toast-description">{description}</p>}
      </div>
      {actions && <div key={`actions-${shown.turns}`} className="toast-actions" data-step={moved}>{actions}</div>}
    </div>
  );
}
