import { dbg } from "./debug.js";

/** Opens a URL in the system browser, else (a URL the shell won't open) in a new window. */
export async function openExternal(url: string) {
  try {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
  } catch (e) {
    dbg("ui", "Opening the system browser failed", e);
    window.open(url, "_blank", "noopener");
  }
}
