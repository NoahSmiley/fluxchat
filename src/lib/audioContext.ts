/**
 * The webview's one AudioContext, for everything it plays through Web Audio: interface sounds and
 * chimes (sounds.ts, notifications.ts), the lobby music, screen share audio (the screen room hands
 * it to LiveKit, voice/session.ts), the sound previews in settings, and the elements of room music,
 * soundboard clips and intro and exit sounds, each at a gain of its own (elementGain.ts). (Voice
 * itself plays in the native engine.)
 *
 * Making a context costs the main thread about 100 ms in Chromium, and a running one keeps an
 * audio thread waking every few milliseconds even in silence. So there is one, made when the app
 * is idle after starting, and it sleeps (suspended) whenever nothing holds it: whatever plays
 * holds it for as long as it plays, and wakes it on the way.
 *
 * It plays on the output device the app's sound goes to (`setContextSink`, lib/audioOutput.ts):
 * the one chosen for voice, where the webview can pick it.
 */

/** How long a context left running with nothing to play (LiveKit resumes it as a room connects) stays awake. */
const SUSPEND_AFTER_MS = 2000;

let ctx: AudioContext | null | undefined;
/** The webview's id for the output device ("": the system default). */
let sinkId = "";
let holds = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

/** The shared context, made on first use; null where Web Audio is unavailable. */
export function audioContext(): AudioContext | null {
  if (ctx === undefined) {
    try {
      ctx = new AudioContext({ latencyHint: "interactive" });
      ctx.addEventListener?.("statechange", settle);
      if (sinkId) applySink(ctx);
    } catch {
      ctx = null;
    }
    settle();
  }
  return ctx;
}

/** What a context can do about its output device where the engine has it (Chromium's, since 110). */
type SinkContext = AudioContext & { sinkId?: unknown; setSinkId?: (sinkId: string) => Promise<void> };

function applySink(context: AudioContext) {
  const c = context as SinkContext;
  // WebKit (the macOS webview) has no setSinkId on a context: it plays on the system default.
  if (typeof c.setSinkId !== "function" || c.sinkId === sinkId) return;
  c.setSinkId(sinkId).catch(() => {});
}

/**
 * Plays the context on the output device `id` (the webview's id for it; "" for the system
 * default), from now on and for a context made later.
 */
export function setContextSink(id: string) {
  sinkId = id;
  if (ctx) applySink(ctx);
}

/** Makes the context while the app is idle after starting, so no sound or call waits for it. */
export function prepareAudioContext() {
  const make = () => {
    const made = ctx === undefined;
    const context = audioContext();
    // Made with nothing to play: asleep at once.
    if (made && context && holds === 0 && context.state === "running") {
      clearIdle();
      context.suspend().catch(() => {});
    }
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(make, { timeout: 5000 });
  else setTimeout(make, 2000);
}

/**
 * Keeps the context running (waking it if it sleeps) until the returned function is called: for
 * as long as something plays through it.
 */
export function holdAudio(): () => void {
  const context = audioContext();
  if (!context) return () => {};
  holds++;
  clearIdle();
  // After any suspend still on its way: a context runs its state changes in order.
  context.resume().catch(() => {});
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holds--;
    settle();
  };
}

/** The context for a sound `ms` long: held while it plays, free to sleep after. */
export function audioContextFor(ms: number): AudioContext | null {
  const release = holdAudio();
  setTimeout(release, ms);
  return ctx ?? null;
}

function clearIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

/** Once nothing holds it, the context goes back to sleep. */
function settle() {
  if (!ctx || holds > 0 || ctx.state !== "running" || idleTimer) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (ctx && holds === 0 && ctx.state === "running") ctx.suspend().catch(() => {});
  }, SUSPEND_AFTER_MS);
}

/** Tests: forget the context, so the next use makes a new one. */
export function resetAudioContext() {
  clearIdle();
  holds = 0;
  sinkId = "";
  ctx = undefined;
}
