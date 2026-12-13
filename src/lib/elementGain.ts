import { audioContext, holdAudio } from "@/lib/audioContext.js";
import { playsOnOutput } from "@/lib/audioOutput.js";

/**
 * How fast a gain follows a change: it closes on its new value with a 25 ms time constant (there in
 * about a tenth of a second), on the audio thread. Quick enough to feel immediate, and never a step
 * in the waveform, so no click: a slider dragged, a deafen, the call's volume changed.
 */
const GLIDE_S = 0.025;

type HoldingParam = AudioParam & { cancelAndHoldAtTime?: (time: number) => AudioParam };

/** Moves `param` to `value` from wherever it is now, smoothly (GLIDE_S). */
export function glide(param: AudioParam, value: number, ctx: BaseAudioContext) {
  const now = ctx.currentTime;
  const p = param as HoldingParam;
  if (typeof p.cancelAndHoldAtTime === "function") p.cancelAndHoldAtTime(now);
  else {
    const at = param.value;
    param.cancelScheduledValues(now);
    param.setValueAtTime(at, now);
  }
  param.setTargetAtTime(value, now, GLIDE_S);
}

/** Moves `param` to `value` at once: for what nobody hears yet. */
function jump(param: AudioParam, value: number, ctx: BaseAudioContext) {
  param.cancelScheduledValues(ctx.currentTime);
  param.setValueAtTime(value, ctx.currentTime);
}

const PLAYING = ["play", "playing"] as const;
const STOPPED = ["pause", "ended", "emptied", "error"] as const;

/**
 * A media element played through the app's AudioContext, at a gain of its own: room music,
 * soundboard clips, intro and exit sounds. The gain may go above 1 (a quiet track turned up, the
 * call's volume past 100%), and every change glides there on the audio thread. While the element
 * plays it holds the context awake.
 *
 * Make one before the element has a source: a source on another origin (the Flux server) is then
 * fetched with CORS, which the server allows the app, and that is what lets Web Audio hear it.
 * Without Web Audio the element's own volume carries the gain, up to 1.
 */
export class ElementGain {
  private readonly ctx: AudioContext | null;
  private readonly node: GainNode | null;
  private readonly source: MediaElementAudioSourceNode | null;
  private release: (() => void) | null = null;
  private level: number;

  constructor(private readonly element: HTMLMediaElement, level: number) {
    this.level = level;
    const ctx = audioContext();
    this.ctx = ctx && typeof ctx.createMediaElementSource === "function" ? ctx : null;
    if (!this.ctx) {
      this.node = this.source = null;
      element.volume = clampUnit(level);
      return;
    }
    element.crossOrigin = "anonymous";
    this.node = this.ctx.createGain();
    this.node.gain.value = level;
    this.source = this.ctx.createMediaElementSource(element);
    this.source.connect(this.node).connect(this.ctx.destination);
    for (const type of PLAYING) element.addEventListener(type, this.hold);
    for (const type of STOPPED) element.addEventListener(type, this.letGo);
  }

  /** The gain from now on: gliding there while the element plays, at once while it doesn't. */
  set(level: number) {
    if (level === this.level) return;
    this.level = level;
    if (!this.node || !this.ctx) {
      this.element.volume = clampUnit(level);
      return;
    }
    if (this.element.paused) jump(this.node.gain, level, this.ctx);
    else glide(this.node.gain, level, this.ctx);
  }

  dispose() {
    this.letGo();
    for (const type of PLAYING) this.element.removeEventListener(type, this.hold);
    for (const type of STOPPED) this.element.removeEventListener(type, this.letGo);
    this.source?.disconnect();
    this.node?.disconnect();
  }

  private readonly hold = () => {
    this.release ??= holdAudio();
  };

  private readonly letGo = () => {
    this.release?.();
    this.release = null;
  };
}

function clampUnit(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

/** Clips playing now, each at its own volume times the call's level. */
const clips = new Set<{ out: ElementGain; volume: number }>();
let callLevel = 1;

/**
 * How loud the call plays (voice/output-level.ts): soundboard clips and intro and exit sounds play
 * at their own volume times it, the ones playing included.
 */
export function setCallLevel(level: number) {
  callLevel = level;
  for (const clip of clips) clip.out.set(clip.volume * level);
}

/**
 * Plays a clip once at `volume` (0 to 1, its own and the listener's soundboard volume) times the
 * call's level, on the output device the call uses. `onDone` runs once it has ended or failed.
 */
export function playClip(url: string, volume: number, onDone?: () => void) {
  const audio = playsOnOutput(new Audio());
  const clip = { out: new ElementGain(audio, volume * callLevel), volume };
  clips.add(clip);
  const done = () => {
    if (!clips.delete(clip)) return;
    clip.out.dispose();
    onDone?.();
  };
  audio.addEventListener("ended", done);
  audio.addEventListener("error", done);
  audio.src = url;
  audio.play().catch(done);
}
