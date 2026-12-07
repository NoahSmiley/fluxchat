import { useKeybindsStore } from "@/stores/keybinds.js";
import { openGlobalKeySettings } from "@/lib/globalKeyAccess.js";
import { Button } from "@/components/ui/index.js";
import { SettingsRow } from "./SettingsSection.js";

/**
 * macOS, with push-to-talk or push-to-mute bound and Input Monitoring missing, so the key works only
 * while Flux is in front: says why in one line and opens the place in System Settings to allow it.
 * Nothing otherwise, Windows included.
 */
export function GlobalKeyAccessRow() {
  const action = useKeybindsStore((s) => s.keybinds.find(
    (kb) => (kb.action === "push-to-talk" || kb.action === "push-to-mute") && kb.key !== null,
  )?.action);
  const missing = useKeybindsStore((s) => s.inputMonitoring === false);
  if (!action || !missing) return null;
  const talk = action === "push-to-talk";
  return (
    <SettingsRow
      label={talk ? "Push to talk in other apps" : "Push to mute in other apps"}
      description={`Flux needs Input Monitoring to hear your ${talk ? "push-to-talk" : "push-to-mute"} key while another app is in front.`}
    >
      <Button onClick={openGlobalKeySettings}>Open System Settings</Button>
    </SettingsRow>
  );
}
