let voiceModule: Promise<typeof import("@/stores/voice/store.js")> | undefined;

/** Loaded on demand so the chat store doesn't pull in the voice stack (LiveKit, audio pipeline) at import time. */
export async function voiceStore() {
  voiceModule ??= import("@/stores/voice/store.js");
  return (await voiceModule).useVoiceStore.getState();
}
