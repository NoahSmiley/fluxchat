import { invoke } from "@tauri-apps/api/core";
import { dumpLogs } from "@/lib/debug.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { streamDiagnostics } from "@/stores/voice/stream-diagnostics.js";

/**
 * Where push to talk stands, step by step: the switch and the keys, what the engine sends, and
 * what the global hook heard (its counters show whether a press reached it, was only seen in the
 * key's state, or never arrived).
 */
async function pushToTalkReport(): Promise<string> {
  const hook = await invoke<Record<string, unknown>>("global_key_status")
    .then((status) => JSON.stringify(status))
    .catch((e: unknown) => `unavailable: ${String(e)}`);
  const { audioSettings, connectedChannelId, isMuted, isDeafened, transmitting, serverMuted, serverDeafened } =
    useVoiceStore.getState();
  const keys = useKeybindsStore.getState().keybinds.map((kb) => `${kb.action} ${kb.key ?? "unset"}`).join(", ");
  return [
    "=== Push to talk ===",
    `Switch ${audioSettings.pushToTalk ? "on" : "off"}; keys: ${keys}`,
    `In a call ${!!connectedChannelId}; muted ${isMuted}, deafened ${isDeafened}, server muted ${serverMuted}, `
      + `server deafened ${serverDeafened}, microphone sent ${transmitting}`,
    `Global hook: ${hook}`,
  ].join("\n");
}

/**
 * Everything a bug report needs, for the clipboard: push to talk's state, a stream's figures (once a
 * second while streaming or watching, the last two minutes), then the client's log and the desktop
 * app's (all kept in memory only, never written anywhere).
 */
export async function copyDiagnostics() {
  const report = await pushToTalkReport();
  const native = await invoke<string[]>("native_logs").catch((e: unknown) => [`(unavailable: ${String(e)})`]);
  await navigator.clipboard.writeText(
    `${report}\n\n${streamDiagnostics()}\n\n=== Client ===\n${dumpLogs()}\n\n=== Desktop app (native) ===\n${native.join("\n")}`,
  );
}
