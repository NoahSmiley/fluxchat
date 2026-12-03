import { createContext, useContext } from "react";
import { isNativeVoice, type NativeModel } from "@/stores/voice/native.js";

/**
 * What the voice settings run against: the desktop app's native engine or the browser. Dev
 * fixtures provide one to show the native engine's settings in a browser, with its model list.
 */
export interface VoiceSettingsEnv {
  native: boolean;
  /** The engine's model list, instead of asking the engine. */
  models?: NativeModel[];
}

export const VoiceSettingsEnvContext = createContext<VoiceSettingsEnv | null>(null);

export function useVoiceSettingsEnv(): VoiceSettingsEnv {
  return useContext(VoiceSettingsEnvContext) ?? { native: isNativeVoice() };
}
