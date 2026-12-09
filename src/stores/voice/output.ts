import { followOutputDevice } from "@/lib/audioOutput.js";
import { dbg } from "@/lib/debug.js";
import { nativeVoice, type NativeDeviceList } from "./native.js";
import type { VoiceStore } from "./types.js";

let generation = 0;

/**
 * The webview's sound on the output device voice uses (lib/audioOutput.ts): the one chosen in
 * settings while the engine lists it, otherwise the system default, as the engine does itself.
 * `devices`: the engine's list when an event just brought it (it is asked for otherwise).
 */
export async function followChosenOutput(store: VoiceStore, devices?: NativeDeviceList): Promise<void> {
  const mine = ++generation;
  const chosen = store.getState().audioSettings.audioOutputDeviceId;
  let name: string | null = null;
  if (chosen) {
    try {
      const list = devices ?? await nativeVoice.devices();
      name = list.outputs.find((d) => d.id === chosen)?.name ?? null;
    } catch (e) {
      dbg("voice", "Listing output devices failed; sounds play on the system default", e);
    }
  }
  // A later change (another choice, a device plugged in) decides instead.
  if (mine !== generation) return;
  await followOutputDevice(name);
}
