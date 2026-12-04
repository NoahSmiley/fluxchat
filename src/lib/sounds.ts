import { API_BASE } from "@/lib/serverUrl.js";

/** Interface sounds, synthesized with Web Audio so no files ship for them. */

let audioCtx: AudioContext | null = null;

function getCtx(): AudioContext {
  if (!audioCtx || audioCtx.state === "closed") {
    audioCtx = new AudioContext();
  }
  if (audioCtx.state === "suspended") {
    audioCtx.resume();
  }
  return audioCtx;
}

function playTone(frequency: number, duration: number, type: OscillatorType = "sine", volume = 0.15) {
  const ctx = getCtx();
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

/** Fetched as a blob so the element never streams from the API. */
function playCustomSound(url: string) {
  fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    })
    .then((blob) => {
      const blobUrl = URL.createObjectURL(blob);
      const audio = new Audio(blobUrl);
      audio.volume = 0.5;
      audio.onended = () => URL.revokeObjectURL(blobUrl);
      audio.onerror = () => URL.revokeObjectURL(blobUrl);
      return audio.play();
    })
    .catch(() => {});
}

/**
 * Someone (or we) joined or left a voice channel: a short beep followed by their custom sound,
 * or the default two-tone chime when they have none.
 */
export function playPresenceSound(action: "join" | "leave", customSoundPath?: string | null) {
  if (!customSoundPath) {
    if (action === "join") {
      playTone(440, 0.12, "sine", 0.12);
      setTimeout(() => playTone(587, 0.15, "sine", 0.12), 80);
    } else {
      playTone(587, 0.12, "sine", 0.10);
      setTimeout(() => playTone(392, 0.18, "sine", 0.10), 80);
    }
    return;
  }
  if (action === "join") playTone(520, 0.12, "sine", 0.12);
  else playTone(400, 0.14, "sine", 0.10);
  // Start the custom sound once the beep has finished, or the two crackle together.
  setTimeout(() => playCustomSound(`${API_BASE}${customSoundPath}`), 180);
}

export function playMuteSound() {
  playTone(300, 0.08, "triangle", 0.08);
}

export function playUnmuteSound() {
  playTone(500, 0.08, "triangle", 0.08);
}

export function playDeafenSound() {
  playTone(250, 0.06, "triangle", 0.06);
  setTimeout(() => playTone(250, 0.06, "triangle", 0.06), 70);
}

export function playUndeafenSound() {
  playTone(400, 0.06, "triangle", 0.06);
  setTimeout(() => playTone(400, 0.06, "triangle", 0.06), 70);
}

export function playLockSound() {
  playTone(800, 0.06, "square", 0.06);
  setTimeout(() => playTone(600, 0.10, "triangle", 0.08), 60);
}

export function playUnlockSound() {
  playTone(500, 0.06, "triangle", 0.06);
  setTimeout(() => playTone(700, 0.10, "sine", 0.08), 60);
}

/** Ascending C–E–G: someone (or we) started streaming. */
export function playStreamStartSound() {
  playTone(523, 0.10, "sine", 0.12);
  setTimeout(() => playTone(659, 0.10, "sine", 0.12), 100);
  setTimeout(() => playTone(784, 0.15, "sine", 0.14), 200);
}

/** Descending G–E–C: a stream ended (someone's, or ours). */
export function playStreamEndSound() {
  playTone(784, 0.10, "sine", 0.11);
  setTimeout(() => playTone(659, 0.10, "sine", 0.11), 100);
  setTimeout(() => playTone(523, 0.16, "sine", 0.12), 200);
}

/** Two quick rising notes: we opened someone's stream. */
export function playWatchStartSound() {
  playTone(659, 0.07, "sine", 0.09);
  setTimeout(() => playTone(988, 0.10, "sine", 0.09), 60);
}

/** The same two notes falling: we closed it. */
export function playWatchStopSound() {
  playTone(988, 0.07, "sine", 0.08);
  setTimeout(() => playTone(659, 0.10, "sine", 0.08), 60);
}

/** Higher and softer than our own: someone started watching our stream. */
export function playViewerJoinSound() {
  playTone(988, 0.06, "sine", 0.07);
  setTimeout(() => playTone(1319, 0.09, "sine", 0.07), 55);
}

/** Someone stopped watching our stream. */
export function playViewerLeaveSound() {
  playTone(1319, 0.06, "sine", 0.06);
  setTimeout(() => playTone(988, 0.09, "sine", 0.06), 55);
}
