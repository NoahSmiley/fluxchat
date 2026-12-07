// How this computer appears in the account's list of computers: its name (the computer's own,
// from the desktop shell), its system, and its call identity's fingerprint, which people also
// see in a call's "Who can hear this call".
import { invoke } from "@tauri-apps/api/core";
import { loadOrCreateIdentity } from "@/lib/e2ee/identity.js";
import { identityFingerprint } from "@/lib/e2ee/pkg/flux_e2ee.js";
import type { DeviceInfo } from "./account.js";

function platformName(agent = navigator.userAgent): string {
  if (/Windows/i.test(agent)) return "Windows";
  if (/Mac/i.test(agent)) return "macOS";
  if (/Linux/i.test(agent)) return "Linux";
  return "Computer";
}

export async function deviceInfo(): Promise<DeviceInfo> {
  const platform = platformName();
  const name = await invoke<string | null>("device_name").catch(() => null);
  const fingerprint = await loadOrCreateIdentity().then((id) => identityFingerprint(id.bytes), () => null);
  return { name: name || (platform === "Computer" ? "This computer" : `${platform} computer`), platform, fingerprint };
}
