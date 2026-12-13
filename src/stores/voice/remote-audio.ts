import type { RemoteAudioTrack, RemoteTrack } from "livekit-client";
import { holdAudio } from "@/lib/audioContext.js";
import { playsOnOutput } from "@/lib/audioOutput.js";
import { glide } from "@/lib/elementGain.js";

interface PlayingTrack {
  identity: string;
  track: RemoteTrack;
  element: HTMLMediaElement;
  /** That participant's volume, 0–2. */
  volume: number;
  /** Carries volume × speaker volume, in the track's Web Audio route. */
  gain?: GainNode;
  /** Lets the app's AudioContext sleep again once the track is gone. */
  release: () => void;
}

const clampUnit = (value: number) => Math.min(Math.max(value, 0), 1);

/**
 * Playback of a call's screen share audio, track by track (keyed by track SID). The screen room
 * has the app's one AudioContext (`webAudioMix`, voice/session.ts), so livekit-client plays each
 * track through Web Audio itself, its element muted:
 *
 *   track → MediaStreamSource → this track's gain → livekit-client's gain (1) → output device
 *
 * The track's gain carries that user's volume (0–2) times the call's level (voice/output-level.ts:
 * the speaker volume, 0 while deafened), gliding to each new value so a change never clicks. Without Web Audio (no context), livekit-client plays the element and
 * its volume carries the product, clamped to 0–1. A track holds the context awake while it plays.
 */
export class RemoteAudio {
  private readonly tracks = new Map<string, PlayingTrack>();

  constructor(private masterVolume: number, private readonly ctx: AudioContext | null) {}

  add(trackSid: string, track: RemoteTrack, identity: string, volume: number) {
    this.remove(trackSid);
    let gain: GainNode | undefined;
    if (this.ctx) {
      gain = this.ctx.createGain();
      gain.gain.value = volume * this.masterVolume;
      // Before attaching, so the route is built with it the first time.
      (track as RemoteAudioTrack).setWebAudioPlugins([gain]);
    }
    const element = track.attach();
    // Without Web Audio the element itself plays (with it, the context does, on the same device).
    if (!gain) playsOnOutput(element).volume = clampUnit(volume * this.masterVolume);
    this.tracks.set(trackSid, { identity, track, element, volume, gain, release: holdAudio() });
  }

  remove(trackSid: string) {
    const playing = this.tracks.get(trackSid);
    if (!playing) return;
    this.tracks.delete(trackSid);
    playing.track.detach(playing.element);
    playing.gain?.disconnect();
    playing.element.pause();
    playing.element.srcObject = null;
    playing.release();
  }

  setParticipantVolume(identity: string, volume: number) {
    for (const playing of this.tracks.values()) {
      if (playing.identity !== identity) continue;
      playing.volume = volume;
      this.apply(playing);
    }
  }

  /** The call's level: the speaker volume, or 0 while deafened. */
  setMasterVolume(volume: number) {
    this.masterVolume = volume;
    for (const playing of this.tracks.values()) this.apply(playing);
  }

  private apply(playing: PlayingTrack) {
    if (playing.gain && this.ctx) glide(playing.gain.gain, playing.volume * this.masterVolume, this.ctx);
    else playing.element.volume = clampUnit(playing.volume * this.masterVolume);
  }

  dispose() {
    for (const trackSid of [...this.tracks.keys()]) this.remove(trackSid);
  }
}
