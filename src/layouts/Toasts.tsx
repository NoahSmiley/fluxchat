import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ItemState } from "@/components/AnimatedList.js";

/** How long a toast takes to leave (--dur-2); the list keeps it mounted this long. */
export const TOAST_EXIT_MS = 150;

let viewport: HTMLElement | null = null;

/**
 * The one corner every toast stacks in (bottom right, clear of the rail), on the toast layer.
 * Created on first use, so the update toast and room toasts share it wherever they render.
 */
function toastViewport(): HTMLElement {
  if (!viewport || !viewport.isConnected) {
    viewport = document.createElement("section");
    viewport.className = "toast-viewport";
    viewport.dataset.uiLayer = "toast";
    viewport.setAttribute("aria-label", "Notifications");
    document.body.appendChild(viewport);
  }
  return viewport;
}

/** Renders toasts into the shared viewport. */
export function ToastPortal({ children }: { children: ReactNode }) {
  return createPortal(children, toastViewport());
}

/**
 * A notice with an icon, a line of text and its actions. Toasts arrive with a short rise and leave
 * with a fade; pass the list state from AnimatedList.
 */
export function Toast({ icon, title, description, actions, state = "idle" }: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  state?: ItemState;
}) {
  return (
    <div className="toast ui-motion" role="status" data-state={state === "exiting" ? "closed" : "open"}>
      {icon && <span className="toast-icon" aria-hidden="true">{icon}</span>}
      <div className="toast-body">
        <p className="toast-title">{title}</p>
        {description && <p className="toast-description">{description}</p>}
      </div>
      {actions && <div className="toast-actions">{actions}</div>}
    </div>
  );
}
