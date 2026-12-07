import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ItemState } from "@/components/AnimatedList.js";
import { GLIDE_MS } from "@/lib/glide.js";
import { glideFlow } from "@/lib/glideFlow.js";

/** How long the list keeps a toast that is leaving: past its fade (src/lib/glideFlow.ts). */
export const TOAST_EXIT_MS = GLIDE_MS;

let viewport: HTMLElement | null = null;

/**
 * The one corner every toast stacks in (bottom right, clear of the rail), on the toast layer.
 * Created on first use, so the update toast and room toasts share it wherever they render. Toasts
 * come and go the way the sidebar's rooms do (flow mode, counted from the corner the stack grows
 * from): a new one fades in rising, one that closes fades where it was, and the rest slide over.
 */
function toastViewport(): HTMLElement {
  if (!viewport || !viewport.isConnected) {
    viewport = document.createElement("section");
    viewport.className = "toast-viewport";
    viewport.dataset.uiLayer = "toast";
    viewport.setAttribute("aria-label", "Notifications");
    document.body.appendChild(viewport);
    glideFlow(viewport, { anchor: "end" });
  }
  return viewport;
}

/** Renders toasts into the shared viewport. */
export function ToastPortal({ children }: { children: ReactNode }) {
  return createPortal(children, toastViewport());
}

/** A notice with an icon, a line of text and its actions. Pass the list state from AnimatedList. */
export function Toast({ icon, title, description, actions, state = "idle" }: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  state?: ItemState;
}) {
  return (
    <div className="toast" role="status" data-glide="" data-state={state}>
      {icon && <span className="toast-icon" aria-hidden="true">{icon}</span>}
      <div className="toast-body">
        <p className="toast-title">{title}</p>
        {description && <p className="toast-description">{description}</p>}
      </div>
      {actions && <div className="toast-actions">{actions}</div>}
    </div>
  );
}
