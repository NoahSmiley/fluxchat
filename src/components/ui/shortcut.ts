type Platform = "mac" | "windows" | "linux";

/** The desktop platform a webview reports, from navigator.platform (or the user agent without one). */
export function platformOf(navigatorPlatform: string, userAgent: string): Platform {
  const name = navigatorPlatform || userAgent;
  if (/Mac|iPhone|iPad/.test(name)) return "mac";
  return /Win/.test(name) ? "windows" : "linux";
}

/**
 * The platform the app runs on. <html data-platform> carries it (set in main.tsx), and platform
 * chrome keys off it: macOS keeps its native overlay scrollbars, Windows gets the app's own.
 */
export const platform: Platform = typeof navigator === "undefined" ? "linux" : platformOf(navigator.platform, navigator.userAgent);

/** True on macOS, where shortcuts read as glyphs (⌘K) instead of words (Ctrl+K). */
export const isMac = platform === "mac";

const MAC_KEYS: Record<string, string> = {
  mod: "⌘", cmd: "⌘", meta: "⌘", ctrl: "⌃", control: "⌃", alt: "⌥", option: "⌥", shift: "⇧",
  enter: "↩", return: "↩", backspace: "⌫", delete: "⌦", escape: "Esc", esc: "Esc", tab: "⇥", space: "Space",
  arrowup: "↑", arrowdown: "↓", arrowleft: "←", arrowright: "→", up: "↑", down: "↓", left: "←", right: "→",
};

const OTHER_KEYS: Record<string, string> = {
  mod: "Ctrl", cmd: "Ctrl", meta: "Win", ctrl: "Ctrl", control: "Ctrl", alt: "Alt", option: "Alt", shift: "Shift",
  enter: "Enter", return: "Enter", backspace: "Backspace", delete: "Del", escape: "Esc", esc: "Esc", tab: "Tab", space: "Space",
  arrowup: "↑", arrowdown: "↓", arrowleft: "←", arrowright: "→", up: "↑", down: "↓", left: "←", right: "→",
};

/**
 * The keys of a shortcut written like "Mod+Shift+K" ("Mod" is ⌘ on macOS and Ctrl elsewhere),
 * named for this platform. Single characters are upper-cased.
 */
export function shortcutKeys(shortcut: string, mac = isMac): string[] {
  const names = mac ? MAC_KEYS : OTHER_KEYS;
  // A "+" separates keys only after another character, so "Mod++" is Mod and the plus key.
  const parts: string[] = [];
  let part = "";
  for (const ch of shortcut) {
    if (ch === "+" && part) {
      parts.push(part);
      part = "";
    } else {
      part += ch;
    }
  }
  if (part) parts.push(part);
  return parts.map((key) => names[key.toLowerCase()] ?? (key.length === 1 ? key.toUpperCase() : key));
}

/** A shortcut as one string: "⌘⇧K" on macOS, "Ctrl+Shift+K" elsewhere. */
export function formatShortcut(shortcut: string, mac = isMac): string {
  return shortcutKeys(shortcut, mac).join(mac ? "" : "+");
}
