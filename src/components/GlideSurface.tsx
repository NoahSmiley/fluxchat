import type { ReactNode } from "react";

/**
 * The surface and contents of an element that changes height (a room card as people come and
 * go, or as it shows faces instead of people), built so Glide (src/lib/glide.ts) can resize it on
 * the compositor:
 * - The surface is drawn in three pieces. The top and bottom keep their rounded corners and
 *   border; the middle scales. Its element sets the look: --frame-bg, --frame-border,
 *   --frame-radius.
 * - The contents sit in a clip whose bottom edge follows the surface's, so rows leaving or
 *   arriving are cut off at the card's edge as it closes or opens, not drawn past it.
 */
export function GlideSurface({ children }: { children: ReactNode }) {
  return (
    <>
      <div className="glide-frame" aria-hidden="true">
        <div className="glide-frame-top" />
        <div className="glide-frame-mid" />
        <div className="glide-frame-bottom" />
      </div>
      <div className="glide-clip">
        <div className="glide-clip-inner">{children}</div>
      </div>
    </>
  );
}
