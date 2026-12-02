import { TrackEvent, type AudioCaptureOptions, type LocalAudioTrack } from "livekit-client";
import type { MicVAD } from "@ricky0123/vad-web";
import { dbg } from "@/lib/debug.js";
import { hasPushToTalk } from "@/stores/keybinds.js";
import type { AudioSettings } from "./types.js";

export type MicSettings = Pick<
  AudioSettings,
  "audioInputDeviceId" | "noiseSuppression" | "echoCancellation" | "autoGainControl" | "voiceGating" | "sensitivity" | "micVolume"
>;

/** Capture constraints for the microphone; the browser's suppression only runs without Krisp. */
export function captureOptions(
  settings: Pick<AudioSettings, "echoCancellation" | "autoGainControl">,
  browserNoiseSuppression: boolean,
): AudioCaptureOptions {
  return {
    echoCancellation: settings.echoCancellation,
    autoGainControl: settings.autoGainControl,
    noiseSuppression: browserNoiseSuppression,
    sampleRate: 48000,
    channelCount: 1,
  };
}

/** Maps sensitivity 0–1 onto Silero speech probabilities 0.3–0.9. */
function vadThresholds(sensitivity: number) {
  const positiveSpeechThreshold = 0.3 + sensitivity * 0.6;
  return { positiveSpeechThreshold, negativeSpeechThreshold: Math.max(0.1, positiveSpeechThreshold - 0.15) };
}

interface Meter {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  samples: Uint8Array<ArrayBuffer>;
}

interface GainStage {
  gain: GainNode;
  output: MediaStreamTrack;
  input: MediaStreamTrack | null;
  source: MediaStreamAudioSourceNode | null;
}

interface Vad {
  instance: MicVAD;
  /** The track the VAD's clone was taken from. */
  source: MediaStreamTrack;
  clone: MediaStreamTrack;
}

/**
 * The local microphone path for one voice session:
 *
 *   capture → Krisp (track processor) → track.mediaStreamTrack → mic gain stage → RTP sender
 *
 * - LiveKit owns capture and mute; mute disables the raw capture track.
 * - Noise suppression is Krisp in the track's processor slot, falling back to the browser's own
 *   suppression when Krisp is off or unavailable; never both.
 * - Voice gating flips `enabled` on the processed track, so others hear silence without a
 *   TrackMuted signal. The VAD listens to a clone, which still hears the mic while the gate is shut.
 * - Mic volume is a Web Audio stage swapped onto the RTP sender. LiveKit re-points the sender
 *   whenever the processor or capture changes, so the gate, gain stage, VAD and level meter follow
 *   every TrackProcessorUpdate and Restarted event.
 * - Capture changes restart the track with the full constraint set (applyConstraints would drop
 *   the others, and Chromium cannot change audio processing on a live track), then re-attach Krisp:
 *   the processor does not survive LiveKit's in-place restart reliably.
 */
export class MicChain {
  private readonly ctx: AudioContext | null;
  private settings: MicSettings;
  private meter: Meter | null = null;
  private gainStage: GainStage | null = null;
  private vad: Vad | null = null;
  private speaking = false;
  /** The track whose `enabled` flag the gate currently drives. */
  private gateTarget: MediaStreamTrack | null = null;
  private disposed = false;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly track: LocalAudioTrack, settings: MicSettings) {
    this.settings = { ...settings };
    let ctx: AudioContext | null = null;
    try {
      ctx = new AudioContext();
    } catch (e) {
      dbg("voice", "Web Audio unavailable: no mic level meter or mic volume", e);
    }
    this.ctx = ctx;
    track.on(TrackEvent.TrackProcessorUpdate, this.handleTrackChange);
    track.on(TrackEvent.Restarted, this.handleTrackChange);
    track.on(TrackEvent.Unmuted, this.applyGate);
    this.tapMeter();
  }

  /**
   * Attaches Krisp, the gain stage and the VAD. Capture already started with the browser's
   * suppression off whenever Krisp is wanted.
   */
  start(): Promise<void> {
    return this.serialize(async () => {
      if (this.settings.noiseSuppression && !(await this.attachKrisp())) {
        await this.restartCapture(true);
      }
      this.syncGainStage();
      await this.syncVad();
    });
  }

  /** Resolves false when Krisp was wanted but unavailable; the browser's suppression runs instead. */
  setNoiseSuppression(enabled: boolean): Promise<boolean> {
    this.settings = { ...this.settings, noiseSuppression: enabled };
    return this.serialize(() => this.reconfigureCapture());
  }

  setCapture(settings: Pick<MicSettings, "audioInputDeviceId" | "echoCancellation" | "autoGainControl">): Promise<void> {
    this.settings = { ...this.settings, ...settings };
    return this.serialize(async () => { await this.reconfigureCapture(); });
  }

  setGating(voiceGating: boolean, sensitivity: number): Promise<void> {
    this.settings = { ...this.settings, voiceGating, sensitivity };
    if (voiceGating && this.vad) {
      this.vad.instance.setOptions(vadThresholds(sensitivity));
      return Promise.resolve();
    }
    return this.serialize(() => this.syncVad());
  }

  setVolume(volume: number) {
    this.settings = { ...this.settings, micVolume: volume };
    this.syncGainStage();
  }

  /** Re-applies the downstream stages, e.g. after a republish gave the track a new sender. */
  resync() {
    this.handleTrackChange();
  }

  /** RMS level of the capture, 0–1. */
  level(): number {
    if (!this.meter) return 0;
    const { analyser, samples } = this.meter;
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) {
      const v = (sample - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / samples.length);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.track.off(TrackEvent.TrackProcessorUpdate, this.handleTrackChange);
    this.track.off(TrackEvent.Restarted, this.handleTrackChange);
    this.track.off(TrackEvent.Unmuted, this.applyGate);
    this.destroyVad();
    this.meter?.source.disconnect();
    this.gainStage?.source?.disconnect();
    this.gainStage?.output.stop();
    this.ctx?.close().catch(() => {});
  }

  private get krispActive() {
    return this.track.getProcessor() !== undefined;
  }

  private readonly handleTrackChange = () => {
    if (this.disposed) return;
    this.tapMeter();
    this.syncGainStage();
    this.applyGate();
    if (this.settings.voiceGating) void this.serialize(() => this.syncVad());
  };

  private readonly applyGate = () => {
    if (this.disposed) return;
    const target = this.track.mediaStreamTrack;
    if (this.gateTarget && this.gateTarget !== target) {
      // Hand the previous target back; once Krisp takes over it is the raw capture track, which
      // must carry exactly LiveKit's mute state.
      this.gateTarget.enabled = !this.track.isMuted;
    }
    this.gateTarget = target;
    if (this.track.isMuted) return;
    const gated = this.settings.voiceGating && this.vad !== null && !hasPushToTalk();
    target.enabled = !gated || this.speaking;
  };

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.pending.then(task, task);
    this.pending = run.catch(() => {});
    return run;
  }

  /** Restarts capture with the current settings, re-attaching Krisp when it is wanted. */
  private async reconfigureCapture(): Promise<boolean> {
    if (this.disposed) return true;
    if (this.krispActive) await this.track.stopProcessor().catch((e) => dbg("voice", "Stopping Krisp failed", e));
    const wantKrisp = this.settings.noiseSuppression;
    await this.restartCapture(!wantKrisp);
    if (!wantKrisp || (await this.attachKrisp())) return true;
    await this.restartCapture(true);
    return false;
  }

  private async restartCapture(browserNoiseSuppression: boolean) {
    if (this.disposed) return;
    try {
      await this.track.restartTrack({
        ...captureOptions(this.settings, browserNoiseSuppression),
        deviceId: this.settings.audioInputDeviceId || undefined,
      });
    } catch (e) {
      dbg("voice", "Restarting mic capture failed", e);
    }
  }

  private async attachKrisp(): Promise<boolean> {
    if (this.disposed) return false;
    try {
      const { KrispNoiseFilter, isKrispNoiseFilterSupported } = await import("@livekit/krisp-noise-filter");
      if (!isKrispNoiseFilterSupported()) {
        dbg("voice", "Krisp is not supported here");
        return false;
      }
      // Background voice cancellation strips too much high end from the speaker's own voice.
      const processor = KrispNoiseFilter({ useBVC: false });
      await this.track.setProcessor(processor);
      await processor.setEnabled(true);
      if (!processor.isEnabled()) throw new Error("Krisp did not enable");
      dbg("voice", "Krisp active");
      return true;
    } catch (e) {
      dbg("voice", "Krisp unavailable", e);
      await this.track.stopProcessor().catch(() => {});
      return false;
    }
  }

  private tapMeter() {
    this.meter?.source.disconnect();
    this.meter = null;
    const capture = this.track.mediaStream?.getAudioTracks()[0];
    if (!this.ctx || !capture) return;
    const source = this.ctx.createMediaStreamSource(new MediaStream([capture]));
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    this.meter = { source, analyser, samples: new Uint8Array(analyser.fftSize) };
  }

  private syncGainStage() {
    if (!this.ctx || (this.settings.micVolume === 1 && !this.gainStage)) return;
    if (!this.gainStage) {
      const gain = this.ctx.createGain();
      const destination = this.ctx.createMediaStreamDestination();
      gain.connect(destination);
      this.gainStage = { gain, output: destination.stream.getAudioTracks()[0], input: null, source: null };
    }
    const stage = this.gainStage;
    stage.gain.gain.value = this.settings.micVolume;
    const input = this.track.mediaStreamTrack;
    if (stage.input !== input) {
      stage.source?.disconnect();
      stage.source = this.ctx.createMediaStreamSource(new MediaStream([input]));
      stage.source.connect(stage.gain);
      stage.input = input;
    }
    const sender = this.track.sender;
    if (sender && sender.track !== stage.output) {
      sender.replaceTrack(stage.output).catch((e) => dbg("voice", "Mic gain replaceTrack failed", e));
    }
  }

  private async syncVad() {
    const source = this.track.mediaStreamTrack;
    if (this.disposed || (this.settings.voiceGating && this.vad?.source === source)) return;
    this.destroyVad();
    this.applyGate();
    if (!this.settings.voiceGating) return;
    const clone = source.clone();
    clone.enabled = true;
    try {
      const { MicVAD } = await import("@ricky0123/vad-web");
      const instance = await MicVAD.new({
        baseAssetPath: "/",
        onnxWASMBasePath: "/",
        // Threaded WASM needs cross-origin isolation, which the Spotify SDK cannot run under.
        ortConfig: (ort) => {
          ort.env.logLevel = "error";
          ort.env.wasm.numThreads = 1;
        },
        getStream: async () => new MediaStream([clone]),
        pauseStream: async () => {},
        resumeStream: async (stream) => stream,
        ...vadThresholds(this.settings.sensitivity),
        redemptionMs: 240,
        minSpeechMs: 90,
        onSpeechStart: () => this.setSpeaking(true),
        onSpeechEnd: () => this.setSpeaking(false),
        onVADMisfire: () => this.setSpeaking(false),
      });
      if (this.disposed || !this.settings.voiceGating) {
        await instance.destroy();
        clone.stop();
        return;
      }
      this.vad = { instance, source, clone };
      dbg("voice", `VAD gating at sensitivity ${this.settings.sensitivity}`);
    } catch (e) {
      clone.stop();
      dbg("voice", "VAD setup failed; transmitting ungated", e);
    }
    this.applyGate();
  }

  private destroyVad() {
    const vad = this.vad;
    if (!vad) return;
    this.vad = null;
    this.speaking = false;
    vad.instance.destroy()
      .catch((e) => dbg("voice", "VAD destroy failed", e))
      .finally(() => vad.clone.stop());
  }

  private setSpeaking(speaking: boolean) {
    this.speaking = speaking;
    this.applyGate();
  }
}
