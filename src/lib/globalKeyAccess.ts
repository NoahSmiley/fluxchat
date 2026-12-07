import { invoke } from "@tauri-apps/api/core";
import { dbg } from "@/lib/debug.js";
import { isMac } from "@/components/ui/shortcut.js";
import { useKeybindsStore } from "@/stores/keybinds.js";

/**
 * macOS only: whether Flux may hear the push-to-talk key while another app is in front (Input
 * Monitoring, or Accessibility, which covers it). The answer goes to the keybinds store, where
 * Settings shows a missing one. With `ask`, macOS asks the person first if it never has: only when
 * push-to-talk is turned on. Windows' hook needs nothing.
 */
export async function checkGlobalKeyAccess(ask: boolean): Promise<boolean> {
  if (!isMac) return true;
  const granted = await invoke<boolean>("global_key_access", { request: ask }).catch((e: unknown) => {
    dbg("keys", "Checking Input Monitoring failed", e);
    return false;
  });
  useKeybindsStore.setState({ inputMonitoring: granted });
  return granted;
}

/** Opens System Settings at Input Monitoring, where Flux is allowed (macOS asks instead if it never has). */
export function openGlobalKeySettings() {
  invoke("open_global_key_settings").catch((e: unknown) => dbg("keys", "Opening System Settings failed", e));
}
