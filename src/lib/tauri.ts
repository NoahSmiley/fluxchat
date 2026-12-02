/** True inside the desktop shell; false in a plain browser (Vite dev server, e2e tests). */
export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Opens a URL in the system browser, falling back to a new tab outside Tauri. */
export async function openExternal(url: string) {
  try {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
  } catch {
    window.open(url, "_blank");
  }
}
