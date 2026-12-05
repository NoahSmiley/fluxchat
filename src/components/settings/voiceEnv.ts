import { createContext, useContext } from "react";
import type { NativeModel } from "@/stores/voice/native.js";

/** Dev fixtures provide the engine's model list, to show the voice settings in a browser. */
export interface VoiceSettingsEnv {
  models?: NativeModel[];
}

export const VoiceSettingsEnvContext = createContext<VoiceSettingsEnv | null>(null);

export function useVoiceSettingsEnv(): VoiceSettingsEnv {
  return useContext(VoiceSettingsEnvContext) ?? {};
}
