// The desktop shell (Tauri) as the voice move test's page has it: the commands the app's call code
// gives the native voice engine (src/stores/voice/native.ts), answered with livekit-client, which
// joins, encrypts with the call's keys, sends a steady tone and measures what it hears of everyone
// else. The engine itself is crates/flux-voice; what is tested here is the app around it.
import { Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack } from "livekit-client";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";

const TONES = [440, 660, 880];
const tone = Number(new URLSearchParams(location.search).get("tone"));
const audio = new AudioContext({ sampleRate: 48_000 });

const listeners = new Set<(event: { payload: unknown }) => void>();
const tell = (payload: unknown) => listeners.forEach((listener) => listener({ payload }));

export async function listen(name: string, listener: (event: { payload: unknown }) => void) {
  if (name === "voice-event") listeners.add(listener);
  return () => void listeners.delete(listener);
}
export const emit = async () => {};
export const emitTo = async () => {};
export const addPluginListener = listen;

/** What one remote microphone sounds like here once decrypted: the tone in it, if any. */
class Meter {
  private readonly element = new Audio();
  private readonly analyser = audio.createAnalyser();
  private readonly block = new Float32Array(4800);

  constructor(track: MediaStreamTrack) {
    const stream = new MediaStream([track]);
    // Chromium gives Web Audio a remote stream only while a media element plays it.
    this.element.muted = true;
    this.element.srcObject = stream;
    void this.element.play().catch(() => {});
    this.analyser.fftSize = 8192;
    audio.createMediaStreamSource(stream).connect(this.analyser);
  }

  /** The tone that makes up most of the last 100 ms, if they are loud enough (Goertzel). */
  heard(): number | null {
    this.analyser.getFloatTimeDomainData(this.block);
    const n = this.block.length;
    const rms = Math.sqrt(this.block.reduce((sum, s) => sum + s * s, 0) / n);
    if (rms < 0.02) return null;
    for (const f of TONES) {
      const c = 2 * Math.cos((2 * Math.PI * f) / audio.sampleRate);
      let [s1, s2] = [0, 0];
      for (let i = 0; i < n; i++) {
        const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
        [s1, s2] = [this.block[i] * hann + c * s1 - s2, s1];
      }
      const amplitude = (4 * Math.sqrt(Math.max(s1 * s1 + s2 * s2 - c * s1 * s2, 0))) / n;
      if (amplitude / (rms * Math.SQRT2) > 0.6) return f;
    }
    return null;
  }

  stop() {
    this.element.srcObject = null;
    this.analyser.disconnect();
  }
}

interface JoinRequest { url: string; token: string; expectedIdentity: string; muted: boolean; deafened: boolean }

class Engine {
  private keys = new FluxKeyProvider();
  private readonly worker = new Worker("/livekit-client/e2ee-worker", { type: "module" });
  private readonly own = new Map<number, Uint8Array>();
  readonly meters = new Map<string, Meter>();
  readonly room: Room;
  private oscillator: OscillatorNode | null = null;
  private sending = false;
  muted = false;
  gone = false;

  constructor(readonly request: JoinRequest) {
    this.room = new Room({ adaptiveStream: false, dynacast: false, e2ee: { keyProvider: this.keys, worker: this.worker } });
  }

  async join() {
    const { room, request } = this;
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _publication, who: RemoteParticipant) => {
      if (track.kind !== Track.Kind.Audio) return;
      this.meters.get(who.identity)?.stop();
      this.meters.set(who.identity, new Meter(track.mediaStreamTrack));
    });
    room.on(RoomEvent.TrackUnsubscribed, (_track, _publication, who) => {
      this.meters.get(who.identity)?.stop();
      this.meters.delete(who.identity);
    });
    for (const event of [RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted]) {
      room.on(event, () => this.tellParticipants());
    }
    room.on(RoomEvent.Reconnecting, () => tell({ type: "connection", state: "reconnecting", error: null }));
    room.on(RoomEvent.Disconnected, () => {
      if (!this.gone) tell({ type: "connection", state: "disconnected", error: "the connection was lost" });
    });
    await room.setE2EEEnabled(true);
    await room.connect(request.url, request.token);
    if (this.gone) return room.disconnect();
    if (room.localParticipant.identity !== request.expectedIdentity) throw new Error("joined as someone else");
    this.muted = request.muted || request.deafened;
    this.tellParticipants();
  }

  /** The microphone goes out only once there is a key to send with, as the engine has it. */
  private async send() {
    if (this.sending || this.gone) return;
    this.sending = true;
    await audio.resume();
    const oscillator = (this.oscillator = audio.createOscillator());
    const gain = audio.createGain();
    const out = audio.createMediaStreamDestination();
    oscillator.frequency.value = tone;
    gain.gain.value = 0.3;
    oscillator.connect(gain).connect(out);
    oscillator.start();
    const published = await this.room.localParticipant.publishTrack(out.stream.getAudioTracks()[0], { source: Track.Source.Microphone, red: false, dtx: false });
    if (this.muted) await published.mute();
    this.tellParticipants();
  }

  async setMuted(muted: boolean) {
    this.muted = muted;
    const microphone = this.room.localParticipant.getTrackPublication(Track.Source.Microphone);
    await (muted ? microphone?.mute() : microphone?.unmute());
    tell({ type: "mic", transmitting: !muted, serverMuted: false, serverDeafened: false });
  }

  setKey(identity: string, index: number, key: Uint8Array) {
    // Ours is sent with as soon as livekit-client has it, so it waits for setSendIndex.
    if (identity === this.request.expectedIdentity) return void this.own.set(index, key);
    return this.keys.setKey(identity, index, key);
  }

  async setSendIndex(index: number) {
    await this.keys.setKey(this.request.expectedIdentity, index, this.own.get(index)!);
    await this.send();
  }

  private tellParticipants() {
    const { localParticipant, remoteParticipants } = this.room;
    const participants = [
      { identity: localParticipant.identity, name: localParticipant.name ?? "", isLocal: true, muted: this.muted, deafened: false },
      ...[...remoteParticipants.values()].map((p) => ({
        identity: p.identity, name: p.name ?? "", isLocal: false, muted: p.getTrackPublication(Track.Source.Microphone)?.isMuted ?? true, deafened: false,
      })),
    ];
    tell({ type: "participants", participants });
  }

  async leave() {
    this.gone = true;
    this.oscillator?.stop();
    this.meters.forEach((meter) => meter.stop());
    this.meters.clear();
    await this.room.disconnect();
    this.worker.terminate();
  }
}

let engine: Engine | null = null;

/** Where the engine is and whom it hears. */
export function engineReport() {
  return {
    url: engine?.request.url ?? null,
    state: engine?.room.state ?? null,
    muted: engine?.muted ?? null,
    heard: Object.fromEntries([...(engine?.meters ?? [])].map(([identity, meter]) => [identity, meter.heard()])),
  };
}

const commands: Record<string, (args: never) => unknown> = {
  async voice_join({ request }: { request: JoinRequest }) {
    const joining = (engine = new Engine(request));
    await joining.join();
    return { identity: request.expectedIdentity, name: "" };
  },
  async voice_leave() {
    const leaving = engine;
    engine = null;
    await leaving?.leave();
  },
  voice_set_muted: ({ muted }: { muted: boolean }) => engine?.setMuted(muted),
  voice_set_e2ee_key: ({ identity, index, key }: { identity: string; index: number; key: number[] }) => engine?.setKey(identity, index, new Uint8Array(key)),
  voice_set_send_key_index: ({ index }: { index: number }) => engine?.setSendIndex(index),
};

/** Commands the test has no part for (devices, the native stream) answer nothing. */
export async function invoke(command: string, args: unknown): Promise<unknown> {
  return (await commands[command]?.(args as never)) ?? null;
}
