import { API_BASE } from "@/lib/serverUrl.js";
import { audioContextFor } from "@/lib/audioContext.js";
import { playClip } from "@/lib/elementGain.js";

/** Interface sounds, synthesized with Web Audio (the app's one context) so no files ship for them. */

/** Start (ms after the first), frequency (Hz), length (s), wave and volume of one tone. */
type Tone = [at: number, frequency: number, duration: number, type: OscillatorType, volume: number];

function playTone(frequency: number, duration: number, type: OscillatorType, volume: number) {
  // Held a little past the tone's end, so its tail isn't cut by the context going back to sleep.
  const ctx = audioContextFor(duration * 1000 + 100);
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, ctx.currentTime);
  gain.gain.setValueAtTime(volume, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(ctx.currentTime);
  osc.stop(ctx.currentTime + duration);
}

function play(...tones: Tone[]) {
  for (const [at, ...tone] of tones) {
    if (at === 0) playTone(...tone);
    else setTimeout(() => playTone(...tone), at);
  }
}

/**
 * Fetched as a blob so the element never streams from the API; played at half volume times the
 * call's output volume, like every sound a person brings to the call.
 */
function playCustomSound(url: string) {
  fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    })
    .then((blob) => {
      const blobUrl = URL.createObjectURL(blob);
      playClip(blobUrl, 0.5, () => URL.revokeObjectURL(blobUrl));
    })
    .catch(() => {});
}

/**
 * Someone (or we) joined or left a voice channel: a short beep followed by their custom sound,
 * or the default two-tone chime when they have none. The beeps and chimes are Flux's own, at their
 * fixed quiet levels; the custom sound follows the call's output volume.
 */
export function playPresenceSound(action: "join" | "leave", customSoundPath?: string | null) {
  if (!customSoundPath) {
    if (action === "join") play([0, 440, 0.12, "sine", 0.12], [80, 587, 0.15, "sine", 0.12]);
    else play([0, 587, 0.12, "sine", 0.10], [80, 392, 0.18, "sine", 0.10]);
    return;
  }
  if (action === "join") play([0, 520, 0.12, "sine", 0.12]);
  else play([0, 400, 0.14, "sine", 0.10]);
  // Start the custom sound once the beep has finished, or the two crackle together.
  setTimeout(() => playCustomSound(`${API_BASE}${customSoundPath}`), 180);
}

export const playMuteSound = () => play([0, 300, 0.08, "triangle", 0.08]);
export const playUnmuteSound = () => play([0, 500, 0.08, "triangle", 0.08]);
export const playDeafenSound = () => play([0, 250, 0.06, "triangle", 0.06], [70, 250, 0.06, "triangle", 0.06]);
export const playUndeafenSound = () => play([0, 400, 0.06, "triangle", 0.06], [70, 400, 0.06, "triangle", 0.06]);
export const playLockSound = () => play([0, 800, 0.06, "square", 0.06], [60, 600, 0.10, "triangle", 0.08]);
export const playUnlockSound = () => play([0, 500, 0.06, "triangle", 0.06], [60, 700, 0.10, "sine", 0.08]);

/** Ascending C–E–G: someone (or we) started streaming. */
export const playStreamStartSound = () => play([0, 523, 0.10, "sine", 0.12], [100, 659, 0.10, "sine", 0.12], [200, 784, 0.15, "sine", 0.14]);

/** Descending G–E–C: a stream ended (someone's, or ours). */
export const playStreamEndSound = () => play([0, 784, 0.10, "sine", 0.11], [100, 659, 0.10, "sine", 0.11], [200, 523, 0.16, "sine", 0.12]);

/** Two quick rising notes: we opened someone's stream. */
export const playWatchStartSound = () => play([0, 659, 0.07, "sine", 0.09], [60, 988, 0.10, "sine", 0.09]);

/** The same two notes falling: we closed it. */
export const playWatchStopSound = () => play([0, 988, 0.07, "sine", 0.08], [60, 659, 0.10, "sine", 0.08]);

/** Higher and softer than our own: someone started watching our stream. */
export const playViewerJoinSound = () => play([0, 988, 0.06, "sine", 0.07], [55, 1319, 0.09, "sine", 0.07]);

/** Someone stopped watching our stream. */
export const playViewerLeaveSound = () => play([0, 1319, 0.06, "sine", 0.06], [55, 988, 0.09, "sine", 0.06]);
