import type { ReactNode } from "react";
import { isMac, shortcutKeys } from "./shortcut.js";
import "./Kbd.css";

/**
 * Keycaps. `shortcut="Mod+K"` renders one cap per key, named for the platform (⌘ K on macOS,
 * Ctrl K elsewhere); children render a single cap as given.
 */
export function Kbd({ shortcut, children, className }: { shortcut?: string; children?: ReactNode; className?: string }) {
  if (shortcut === undefined) return <kbd className={`ui-kbd ${className ?? ""}`}>{children}</kbd>;
  const keys = shortcutKeys(shortcut);
  return (
    <span className={`ui-kbd-group ${className ?? ""}`} aria-label={keys.join(isMac ? " " : "+")}>
      {keys.map((key, i) => (
        <kbd key={i} className="ui-kbd" aria-hidden="true">{key}</kbd>
      ))}
    </span>
  );
}
