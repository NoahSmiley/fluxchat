// The desktop's side of the voice interop test (ios/scripts/voicetest.sh), in headless Chromium:
// people in a call made of the desktop app's own call encryption (src/lib/e2ee/call.ts over the
// protocol core's WASM, with its FluxKeyProvider) and the LiveKit JS client, each on its own
// gateway socket. A member sends a steady tone and measures what it hears from everyone else; an
// eavesdropper gets into the LiveKit room with a token but never into the call's group.
//
// The harness (harness.mjs) serves this page, hands it commands and keeps what it reports.
import { Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack } from "livekit-client";
import type { E2EEServerEvent } from "@/types/shared.js";
import { CallE2EE, type E2EEStatus, type KeySink } from "@/lib/e2ee/call";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys";
import { generateIdentity, identityFingerprint } from "@/lib/e2ee/pkg/flux_e2ee.js";
import { loadE2ee } from "@/lib/e2ee/wasm";

const query = new URLSearchParams(location.search);
const SERVER = query.get("server") ?? "";
const GATEWAY = SERVER.replace(/^http/, "ws") + "/gateway";
const TONES = [440, 550, 660, 880, 990];

/** How each peer takes part: a member of the call; or in the LiveKit room only, with keys of its
 * own (wrong ones), with no encryption at all, or under someone else's identity with a key it kept
 * (`forge`). */
type Mode = "member" | "wrongKey" | "clear" | "forge";

/** A frame key a member kept: someone's, at a ring index. */
interface Stolen {
  key: Uint8Array;
  index: number;
}

interface PeerSpec {
  name: string;
  token: string;
  userId: string;
  mode: Mode;
  /** The tone it sends, if any. */
  tone?: number;
  /** A LiveKit token (and the address) of the harness's own, in place of the server's. */
  livekit?: string;
  livekitUrl?: string;
}

const audio = new AudioContext({ sampleRate: 48000 });

/** Goertzel over a Hann-windowed block, as the phone's probe measures (CallProbe.swift). */
function measure(block: Float32Array, rate: number) {
  const n = block.length;
  let energy = 0;
  for (const s of block) energy += s * s;
  const rms = Math.sqrt(energy / n);
  const tones: Record<string, number> = {};
  for (const f of TONES) {
    const coefficient = 2 * Math.cos((2 * Math.PI * f) / rate);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      const s = block[i] * hann + coefficient * s1 - s2;
      s2 = s1;
      s1 = s;
    }
    const power = s1 * s1 + s2 * s2 - coefficient * s1 * s2;
    const amplitude = (4 * Math.sqrt(Math.max(power, 0))) / n;
    tones[String(f)] = rms > 1e-4 ? Math.min(amplitude / (rms * Math.SQRT2), 1.5) : 0;
  }
  return { rms, tones };
}

/** A tone is heard in a 100 ms block only if the block is loud enough (an RMS of 0.02, about 18 dB
 * under the members' tones as decoded) and mostly that tone (a share of 0.6): decoder noise from
 * frames that don't decrypt scores high shares at tiny levels, and a real leak is loud. */
const HEARD_RMS = 0.02;
const HEARD_SHARE = 0.6;

/** What one remote microphone sounds like here, after LiveKit decoded (and decrypted) it: the last
 * 100 ms, and, every 100 ms since it was subscribed, the blocks each tone was heard in. */
class Meter {
  private readonly analyser: AnalyserNode;
  private readonly element: HTMLAudioElement;
  private readonly buffer = new Float32Array(4800);
  /** The track's inbound RTP counters, refreshed once a second. */
  rtp: { packets: number; bytes: number; lost: number } | null = null;
  private readonly stats: ReturnType<typeof setInterval>;
  private readonly blocks: Record<string, number> = Object.fromEntries(TONES.map((f) => [String(f), 0]));
  private readonly sampler: ReturnType<typeof setInterval>;

  constructor(track: MediaStreamTrack, source?: RemoteTrack) {
    this.sampler = setInterval(() => {
      const { rms, tones } = this.latest();
      for (const f of TONES) if (rms >= HEARD_RMS && tones[String(f)] >= HEARD_SHARE) this.blocks[String(f)] += 1;
    }, 100);
    this.stats = setInterval(() => {
      void source?.getRTCStatsReport?.().then((report) => {
        report?.forEach((s: { type: string; packetsReceived?: number; bytesReceived?: number; packetsLost?: number }) => {
          if (s.type === "inbound-rtp") this.rtp = { packets: s.packetsReceived ?? 0, bytes: s.bytesReceived ?? 0, lost: s.packetsLost ?? 0 };
        });
      });
    }, 1000);
    const stream = new MediaStream([track]);
    // Chromium hands a remote WebRTC stream to Web Audio only while a media element plays it;
    // muted, and the browser runs with --mute-audio besides.
    this.element = new Audio();
    this.element.muted = true;
    this.element.srcObject = stream;
    void this.element.play().catch(() => {});
    this.analyser = audio.createAnalyser();
    this.analyser.fftSize = 8192;
    audio.createMediaStreamSource(stream).connect(this.analyser);
  }

  private latest() {
    this.analyser.getFloatTimeDomainData(this.buffer);
    return measure(this.buffer, audio.sampleRate);
  }

  reading() {
    return { ...this.latest(), blocks: { ...this.blocks }, rtp: this.rtp };
  }

  stop() {
    clearInterval(this.stats);
    clearInterval(this.sampler);
    this.element.srcObject = null;
    this.analyser.disconnect();
  }
}

class Peer {
  status: E2EEStatus | null = null;
  fingerprint = "";
  log: string[] = [];
  private ws: WebSocket | null = null;
  private e2ee: CallE2EE | null = null;
  private room: Room | null = null;
  private worker: Worker | null = null;
  private keys: FluxKeyProvider | null = null;
  private oscillator: OscillatorNode | null = null;
  private gain: GainNode | null = null;
  private readonly meters = new Map<string, Meter>();
  private readonly identity: Uint8Array;
  private channelId = "";
  occupants: string[] = [];
  /** Who knocked on a room this peer may open. */
  knocks: string[] = [];
  /** A key this member kept (`steal`). */
  stolen: Stolen | null = null;
  /** How its frames go out: encrypted, or in clear (`sendClear`). */
  sending = "encrypted";

  constructor(readonly spec: PeerSpec) {
    this.identity = generateIdentity();
    this.fingerprint = identityFingerprint(this.identity);
  }

  private note(text: string) {
    this.log.push(`${new Date().toISOString().slice(11, 23)} ${text}`);
    if (this.log.length > 60) this.log.shift();
  }

  async join(channelId: string) {
    this.channelId = channelId;
    let url: string;
    let token: string;
    if (this.spec.livekit && this.spec.livekitUrl) {
      ({ url, token } = { url: this.spec.livekitUrl, token: this.spec.livekit });
    } else {
      const answer = await fetch(`${SERVER}/api/voice/token`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.spec.token}`, "content-type": "application/json" },
        body: JSON.stringify({ channelId }),
      });
      if (!answer.ok) throw new Error(`voice token: ${answer.status} ${await answer.text()}`);
      ({ url, token } = (await answer.json()) as { url: string; token: string });
    }

    const encrypted = this.spec.mode !== "clear";
    if (encrypted) {
      this.keys = new FluxKeyProvider();
      this.worker = new Worker("/e2ee-worker.js", { type: "module" });
    }
    const room = new Room({
      adaptiveStream: false,
      dynacast: false,
      ...(encrypted && this.keys && this.worker && { e2ee: { keyProvider: this.keys, worker: this.worker } }),
    });
    this.room = room;
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, participant: RemoteParticipant) => {
      if (track.kind !== Track.Kind.Audio) return;
      this.meters.get(participant.identity)?.stop();
      this.meters.set(participant.identity, new Meter(track.mediaStreamTrack, track));
      this.note(`subscribed to ${participant.identity}`);
    });
    room.on(RoomEvent.EncryptionError, (error) => this.note(`encryption error: ${error.message}`));
    room.on(RoomEvent.Disconnected, (reason) => this.note(`disconnected from LiveKit (${reason})`));
    room.on(RoomEvent.ParticipantEncryptionStatusChanged, (enabled, participant) =>
      this.note(`encryption ${enabled ? "on" : "off"} for ${participant?.identity ?? "?"}`));
    room.on(RoomEvent.ParticipantConnected, (participant) => {
      if (this.spec.mode === "wrongKey") void this.installWrongKeys(participant.identity);
    });
    if (encrypted) await room.setE2EEEnabled(true);
    await room.connect(url, token, { autoSubscribe: true });
    this.note(`connected to LiveKit as ${room.localParticipant.identity}`);
    if (this.spec.mode === "wrongKey") {
      for (const p of room.remoteParticipants.values()) await this.installWrongKeys(p.identity);
      await this.installWrongKeys(this.spec.userId);
    }
    if (this.spec.tone && this.spec.mode !== "forge") await this.sendTone(this.spec.tone);
    if (this.spec.mode === "member") await this.joinCall(channelId);
  }

  /** Keeps `userId`'s voice frame key of the epoch this member is in, as any member can: every
   * member derives every member's frame secret. */
  steal(userId: string) {
    const member = (this.e2ee as unknown as { member: { frameSecret(u: string, p: string): Uint8Array; epoch(): number } } | null)?.member;
    if (!member) throw new Error("not in a group");
    this.stolen = { key: member.frameSecret(userId, "voice"), index: member.epoch() % 16 };
    this.note(`kept ${userId}'s key at index ${this.stolen.index}`);
  }

  /** In LiveKit's room under the identity its token gives (someone else's), sending its tone
   * under `stolen`. */
  async forge(channelId: string, stolen: Stolen) {
    await this.join(channelId);
    await this.keys!.setKey(this.spec.userId, stolen.index, stolen.key);
    await this.sendTone(this.spec.tone ?? 990);
    this.note(`sending as ${this.spec.userId} under a kept key at index ${stolen.index}`);
  }

  /** Its microphone muted or back on, as the desktop's mute button does it: the publication says
   * so, and the others show the mute. */
  async setMuted(muted: boolean) {
    for (const publication of this.room?.localParticipant.audioTrackPublications.values() ?? []) {
      if (publication.source !== Track.Source.Microphone) continue;
      if (muted) await publication.mute();
      else await publication.unmute();
    }
    this.note(muted ? "muted" : "unmuted");
  }

  /** Its frames go out in clear while its track stays marked encrypted: bare (`clear`), with the
   * trailer LiveKit's server named for server-injected frames (`sif`), or with LiveKit's default
   * magic bytes (`magic`), at 990 Hz; `off` goes back to encrypting its own tone. */
  async sendClear(mode: string) {
    if (!this.worker || !this.oscillator || !this.gain) throw new Error("not sending");
    // Neither tone ever goes out the other way (its own encrypted tone in clear, 990 Hz
    // encrypted): the tone is silent across each switch, with a moment for frames already made.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
    this.gain.gain.value = 0;
    await settle();
    if (mode === "off") {
      this.worker.postMessage({ kind: "fluxClear", data: null });
      await settle();
      this.oscillator.frequency.value = this.spec.tone ?? 440;
      this.gain.gain.value = 0.3;
      this.sending = "encrypted";
      return;
    }
    let trailer: number[] = [];
    if (mode === "sif" || mode === "silence") {
      const sif = (this.room as unknown as { engine?: { latestJoinResponse?: { sifTrailer?: Uint8Array } } })?.engine?.latestJoinResponse?.sifTrailer;
      if (!sif?.length) throw new Error("LiveKit named no trailer");
      trailer = [...sif];
    }
    if (mode === "magic") trailer = [...new TextEncoder().encode("LK-ROCKS")];
    this.oscillator.frequency.value = 990;
    this.worker.postMessage({ kind: "fluxClear", data: { trailer, silence: mode === "silence" } });
    await settle();
    this.gain.gain.value = 0.3;
    this.sending = mode;
    this.note(`sending in clear (${mode}, a trailer of ${trailer.length})`);
  }

  /** The trailer LiveKit named for server-injected frames, if any. */
  get sifTrailer(): number {
    const sif = (this.room as unknown as { engine?: { latestJoinResponse?: { sifTrailer?: Uint8Array } } })?.engine?.latestJoinResponse?.sifTrailer;
    return sif?.length ?? 0;
  }

  /** Into the call's group, as the desktop joins it (src/stores/voice/session.ts). */
  private async joinCall(channelId: string) {
    const ws = new WebSocket(`${GATEWAY}?token=${encodeURIComponent(this.spec.token)}`);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("gateway"));
    });
    ws.onmessage = (message) => {
      const event = JSON.parse(String(message.data)) as { type: string; channelId?: string; userId?: string; participants?: { userId: string }[] };
      if (event.type === "voice_state" && event.channelId === channelId) this.occupants = (event.participants ?? []).map((p) => p.userId);
      if (event.type === "room_knock" && event.userId) this.knocks.push(event.userId);
      if (event.type.startsWith("e2ee_")) this.e2ee?.handle(event as E2EEServerEvent);
    };
    ws.send(JSON.stringify({ type: "voice_state_update", channelId, action: "join", e2ee: 1 }));
    const keys = this.keys!;
    const self = this.spec.userId;
    const sink: KeySink = {
      // The voice room's keys; screen keys are for a room this test doesn't join.
      setRemoteKey: (purpose, identity, index, key) => (purpose === "voice" ? keys.setKey(identity, index, key) : undefined),
      setOwnKey: (purpose, index, key) => {
        if (purpose === "voice") void keys.setKey(self, index, key);
      },
    };
    this.e2ee = new CallE2EE({ channelId, selfUserId: self, identity: this.identity, send: (e) => ws.send(JSON.stringify(e)), keys: sink });
    this.e2ee.subscribe((status) => {
      this.status = status;
      this.note(`e2ee ${status.state} epoch ${status.epoch}`);
    });
  }

  /** Keys of its own for everyone: it decrypts nothing of the call's. */
  private async installWrongKeys(identity: string) {
    for (let index = 0; index < 16; index++) {
      await this.keys!.setKey(identity, index, crypto.getRandomValues(new Uint8Array(32)));
    }
  }

  private async sendTone(frequency: number) {
    await audio.resume();
    const oscillator = audio.createOscillator();
    oscillator.frequency.value = frequency;
    const gain = audio.createGain();
    gain.gain.value = 0.3;
    this.gain = gain;
    const destination = audio.createMediaStreamDestination();
    oscillator.connect(gain).connect(destination);
    oscillator.start();
    this.oscillator = oscillator;
    // Plain Opus, as the desktop sends: never RED.
    await this.room!.localParticipant.publishTrack(destination.stream.getAudioTracks()[0], {
      source: Track.Source.Microphone,
      red: false,
      dtx: false,
    });
    this.note(`sending ${frequency} Hz`);
  }

  /** Out of the call's group (the gateway hears a leave, and flux-server takes this peer out of
   * LiveKit), then back in LiveKit's room alone, with a fresh token (as anyone may ask for one),
   * sending with the last key it had: a former member the others must not hear any more. */
  async leaveGroupKeepSending() {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "voice_state_update", channelId: this.channelId, action: "leave" }));
    }
    // The member goes; the key provider, with our last own key, stays.
    this.e2ee?.dispose();
    this.e2ee = null;
    const previous = this.room;
    this.room = null;
    this.oscillator?.stop();
    for (const meter of this.meters.values()) meter.stop();
    this.meters.clear();
    // Taken out by the server, or let go here if it hasn't been yet.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await previous?.disconnect();
    const answer = await fetch(`${SERVER}/api/voice/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.spec.token}`, "content-type": "application/json" },
      body: JSON.stringify({ channelId: this.channelId }),
    });
    if (!answer.ok) throw new Error(`voice token: ${answer.status} ${await answer.text()}`);
    const { url, token } = (await answer.json()) as { url: string; token: string };
    const room = new Room({ adaptiveStream: false, dynacast: false, e2ee: { keyProvider: this.keys!, worker: this.worker! } });
    this.room = room;
    room.on(RoomEvent.Disconnected, (reason) => this.note(`disconnected from LiveKit (${reason})`));
    await room.setE2EEEnabled(true);
    await room.connect(url, token, { autoSubscribe: false });
    if (this.spec.tone) await this.sendTone(this.spec.tone);
    this.note("left the group, back in LiveKit, still sending with the old key");
  }

  /** Back into LiveKit's room after someone took its identity there, with a fresh token and the
   * same keys, sending its tone again. */
  async relink() {
    await this.room?.disconnect();
    this.oscillator?.stop();
    for (const meter of this.meters.values()) meter.stop();
    this.meters.clear();
    const answer = await fetch(`${SERVER}/api/voice/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.spec.token}`, "content-type": "application/json" },
      body: JSON.stringify({ channelId: this.channelId }),
    });
    if (!answer.ok) throw new Error(`voice token: ${answer.status} ${await answer.text()}`);
    const { url, token } = (await answer.json()) as { url: string; token: string };
    const room = new Room({ adaptiveStream: false, dynacast: false, e2ee: { keyProvider: this.keys!, worker: this.worker! } });
    this.room = room;
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, participant: RemoteParticipant) => {
      if (track.kind !== Track.Kind.Audio) return;
      this.meters.get(participant.identity)?.stop();
      this.meters.set(participant.identity, new Meter(track.mediaStreamTrack, track));
    });
    room.on(RoomEvent.Disconnected, (reason) => this.note(`disconnected from LiveKit (${reason})`));
    await room.setE2EEEnabled(true);
    await room.connect(url, token, { autoSubscribe: true });
    if (this.spec.tone) await this.sendTone(this.spec.tone);
    this.note("back in LiveKit's room");
  }

  async leave() {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "voice_state_update", channelId: this.channelId, action: "leave" }));
    }
    this.e2ee?.dispose();
    this.e2ee = null;
    this.status = null;
    this.oscillator?.stop();
    for (const meter of this.meters.values()) meter.stop();
    this.meters.clear();
    await this.room?.disconnect();
    this.room = null;
    this.worker?.terminate();
    this.ws?.close();
    this.ws = null;
  }

  report() {
    const heard: Record<string, unknown> = {};
    for (const [identity, meter] of this.meters) heard[identity] = meter.reading();
    const others: Record<string, unknown> = {};
    for (const p of this.room?.remoteParticipants.values() ?? []) {
      const mic = p.getTrackPublication(Track.Source.Microphone);
      others[p.identity] = {
        metadata: p.metadata ?? null, micMuted: mic ? mic.isMuted : null, micPublished: !!mic,
        level: p.audioLevel, speaking: p.isSpeaking, encrypted: p.isEncrypted,
      };
    }
    return {
      name: this.spec.name,
      userId: this.spec.userId,
      mode: this.spec.mode,
      fingerprint: this.fingerprint,
      inRoom: !!this.room,
      connected: this.room?.state === "connected",
      e2ee: this.status?.state ?? null,
      epoch: this.status?.epoch ?? null,
      callCode: this.status?.callCode ?? null,
      roster: this.status?.roster ?? [],
      occupants: this.occupants,
      knocks: this.knocks,
      sending: this.sending,
      sifTrailer: this.sifTrailer,
      stolen: this.stolen ? this.stolen.index : null,
      heard,
      others,
      log: this.log,
    };
  }
}

async function main() {
  await loadE2ee();
  const setup = (await (await fetch("/setup")).json()) as { peers: PeerSpec[] };
  const peers = new Map(setup.peers.map((spec) => [spec.name, new Peer(spec)]));
  setInterval(() => {
    const body = JSON.stringify(Object.fromEntries([...peers].map(([name, peer]) => [name, peer.report()])));
    void fetch("/report", { method: "POST", body }).catch(() => {});
  }, 250);
  for (;;) {
    const command = (await (await fetch("/command")).json()) as {
      peer?: string; action?: string; channelId?: string; id?: number; userId?: string; mode?: string;
    };
    const peer = command.peer ? peers.get(command.peer) : undefined;
    let error: string | null = null;
    try {
      if (peer && command.action === "join" && command.channelId) await peer.join(command.channelId);
      if (peer && command.action === "leave") await peer.leave();
      if (peer && (command.action === "mute" || command.action === "unmute")) await peer.setMuted(command.action === "mute");
      if (peer && command.action === "leaveGroupKeepSending") await peer.leaveGroupKeepSending();
      if (peer && command.action === "steal" && command.userId) peer.steal(command.userId);
      if (peer && command.action === "relink") await peer.relink();
      if (peer && command.action === "sendClear" && command.mode) await peer.sendClear(command.mode);
      if (peer && command.action === "forge" && command.channelId) {
        const stolen = peers.get("finn")?.stolen;
        if (!stolen) throw new Error("finn kept no key");
        await peer.forge(command.channelId, stolen);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (command.id !== undefined) await fetch("/done", { method: "POST", body: JSON.stringify({ id: command.id, error }) });
  }
}

void main();
