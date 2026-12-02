import "react";

declare module "react" {
  interface CSSProperties {
    /** CSS custom properties, e.g. style={{ "--ring-color": color }}. */
    [variable: `--${string}`]: string | number | undefined;
  }
}
