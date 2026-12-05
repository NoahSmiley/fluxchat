import type { RemoteTrack } from "livekit-client";
import { dbg } from "@/lib/debug.js";

interface PlayingTrack {
  identity: string;
  track: RemoteTrack;
  element: HTMLMediaElement;
  /** That participant's volume, 0–2. */
  volume: number;
  source?: MediaElementAudioSourceNode;
  gain?: GainNode;
}

const clampUnit = (value: number) => Math.min(Math.max(value, 0), 1);

/**
 * Playback of a call's screen share audio, track by track (keyed by track SID):
 *
 *   track.attach() <audio> → MediaElementSource → participant gain → master gain → output device
 *
 * The participant gain carries that user's volume (0–2) and the master gain the speaker volume, or 0
 * while deafened. Elements stay at volume 1 because Chromium applies element.volume before the
 * source node, so setting both attenuates twice. An element Web Audio can't take (LiveKit reuses
 * audio elements, and one routed into an earlier call's graph can't be routed again) plays
 * directly and its own volume carries the product, clamped to 0–1.
 */
export class RemoteAudio {
  private readonly ctx: AudioContext | null = null;
  private readonly master: GainNode | null = null;
  private readonly tracks = new Map<string, PlayingTrack>();

  constructor(private masterVolume: number) {
    try {
      this.ctx = new AudioContext();
      this.master = this.ctx.createGain();
      this.master.gain.value = masterVolume;
      this.master.connect(this.ctx.destination);
    } catch (e) {
      dbg("voice", "Web Audio unavailable, remote audio plays through its elements", e);
      this.ctx = null;
      this.master = null;
    }
  }

  add(trackSid: string, track: RemoteTrack, identity: string, volume: number) {
    this.remove(trackSid);
    const playing: PlayingTrack = { identity, track, element: track.attach(), volume };
    if (this.ctx && this.master) {
      try {
        playing.source = this.ctx.createMediaElementSource(playing.element);
        playing.gain = this.ctx.createGain();
        playing.gain.gain.value = volume;
        playing.source.connect(playing.gain).connect(this.master);
        playing.element.volume = 1;
        if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
      } catch (e) {
        dbg("voice", `remote audio for ${identity} falls back to element volume`, e);
        playing.source?.disconnect();
        playing.source = undefined;
        playing.gain = undefined;
      }
    }
    if (!playing.gain) playing.element.volume = clampUnit(volume * this.masterVolume);
    this.tracks.set(trackSid, playing);
  }

  remove(trackSid: string) {
    const playing = this.tracks.get(trackSid);
    if (!playing) return;
    this.tracks.delete(trackSid);
    playing.source?.disconnect();
    playing.gain?.disconnect();
    playing.track.detach(playing.element);
    playing.element.pause();
    playing.element.srcObject = null;
  }

  setParticipantVolume(identity: string, volume: number) {
    for (const playing of this.tracks.values()) {
      if (playing.identity !== identity) continue;
      playing.volume = volume;
      if (playing.gain) playing.gain.gain.value = volume;
      else playing.element.volume = clampUnit(volume * this.masterVolume);
    }
  }

  /** Speaker volume, or 0 to deafen. */
  setMasterVolume(volume: number) {
    this.masterVolume = volume;
    if (this.master) this.master.gain.value = volume;
    for (const playing of this.tracks.values()) {
      if (!playing.gain) playing.element.volume = clampUnit(playing.volume * volume);
    }
  }

  dispose() {
    for (const trackSid of [...this.tracks.keys()]) this.remove(trackSid);
    this.master?.disconnect();
    this.ctx?.close().catch(() => {});
  }
}
