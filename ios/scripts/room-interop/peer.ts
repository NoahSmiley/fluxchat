// The desktop's side of the room interop test (ios/scripts/roomtest.sh), in headless Chromium:
// people in a call made of the desktop app's own call encryption (src/lib/e2ee/call.ts over the
// protocol core's WASM, with its FluxKeyProvider) and the LiveKit JS client, each on its own gateway
// socket, who share their screens into the call's screen room the ways the test needs:
//
//   stream    as the desktop app's native stream does: `<userId>-stream` on the server's stream
//             token, frames encrypted with the member's own `screen` key from the call's group,
//             H.264, with the stream's audio (a 784 Hz tone)
//   badKey    a member of the call whose screen share is encrypted with a key of its own
//   clear     a member of the call whose screen share is sent in clear
//   outsider  someone not in the call sharing in clear on their own screen token
//   injected  what a server could add: an identity that maps to no member, on a token the harness
//             signs with LiveKit's key, encrypted with keys of its own, and another sending in clear
//
// The picture is four quarters (red, green, blue, white) and a bar that moves, so the phone can tell
// the frame it shows is the one sent. The harness (harness.mjs) serves this page, hands it commands
// and keeps what it reports.
import { Room, RoomEvent, Track, type LocalTrack } from "livekit-client";
import type { E2EEServerEvent } from "@/types/shared.js";
import { CallE2EE, type E2EEStatus, type KeySink } from "@/lib/e2ee/call";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys";
import { generateIdentity, identityFingerprint } from "@/lib/e2ee/pkg/flux_e2ee.js";
import { loadE2ee } from "@/lib/e2ee/wasm";

const query = new URLSearchParams(location.search);
const SERVER = query.get("server") ?? "";
const GATEWAY = SERVER.replace(/^http/, "ws") + "/gateway";

type Share = "stream" | "badKey" | "clear" | "outsider" | "injected";

interface PeerSpec {
  name: string;
  token: string;
  userId: string;
  /** In the call's group (a gateway voice join and the call's MLS member). */
  member: boolean;
  /** For injected peers: the LiveKit token the harness signed, and where. */
  livekit?: { url: string; token: string; identity: string; encrypted: boolean };
}

const audio = new AudioContext({ sampleRate: 48000 });

/** A canvas of four coloured quarters and a moving bar, as a video track; and a tone. */
function pattern(width: number, height: number): MediaStreamTrack {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  let frame = 0;
  const draw = () => {
    ctx.fillStyle = "#ff0000";
    ctx.fillRect(0, 0, width / 2, height / 2);
    ctx.fillStyle = "#00ff00";
    ctx.fillRect(width / 2, 0, width / 2, height / 2);
    ctx.fillStyle = "#0000ff";
    ctx.fillRect(0, height / 2, width / 2, height / 2);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(width / 2, height / 2, width / 2, height / 2);
    // A bar along the middle that moves every frame, so every frame is new.
    ctx.fillStyle = "#000000";
    ctx.fillRect((frame * 8) % width, height / 2 - 10, 40, 20);
    frame++;
  };
  draw();
  setInterval(draw, 1000 / 30);
  return canvas.captureStream(30).getVideoTracks()[0];
}

async function tone(frequency: number): Promise<MediaStreamTrack> {
  await audio.resume();
  const oscillator = audio.createOscillator();
  oscillator.frequency.value = frequency;
  const gain = audio.createGain();
  gain.gain.value = 0.3;
  const destination = audio.createMediaStreamDestination();
  oscillator.connect(gain).connect(destination);
  oscillator.start();
  return destination.stream.getAudioTracks()[0];
}

async function randomKeys(keys: FluxKeyProvider, identity: string) {
  for (let index = 0; index < 16; index++) await keys.setKey(identity, index, crypto.getRandomValues(new Uint8Array(32)));
}

class Peer {
  status: E2EEStatus | null = null;
  log: string[] = [];
  occupants: string[] = [];
  /** `soundboard_play` events this peer's gateway heard. */
  sounds: { username: string; soundId: string }[] = [];
  /** What the screen room's others say they watch and decode (`flux.watching`, `flux.decode`). */
  attributes: Record<string, Record<string, string>> = {};
  sharing: Share | null = null;
  published: string[] = [];
  private ws: WebSocket | null = null;
  private e2ee: CallE2EE | null = null;
  private screen: Room | null = null;
  private screenKeys: FluxKeyProvider | null = null;
  private worker: Worker | null = null;
  private readonly identity = generateIdentity();
  readonly fingerprint = identityFingerprint(this.identity);
  private channelId = "";
  /** The call's latest own screen key, for a stream that starts after it came. */
  private ownScreen: { index: number; key: Uint8Array } | null = null;

  constructor(readonly spec: PeerSpec) {}

  private note(text: string) {
    this.log.push(`${new Date().toISOString().slice(11, 23)} ${text}`);
    if (this.log.length > 80) this.log.shift();
  }

  /** Into the call: the gateway's voice join and the call's group, as the desktop joins it. */
  async join(channelId: string) {
    this.channelId = channelId;
    const ws = new WebSocket(`${GATEWAY}?token=${encodeURIComponent(this.spec.token)}`);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("gateway"));
    });
    ws.onmessage = (message) => {
      const event = JSON.parse(String(message.data)) as { type: string; channelId?: string; soundId?: string; username?: string; participants?: { userId: string }[] };
      if (event.type === "voice_state" && event.channelId === channelId) this.occupants = (event.participants ?? []).map((p) => p.userId);
      if (event.type === "soundboard_play") this.sounds.push({ username: event.username ?? "", soundId: event.soundId ?? "" });
      if (event.type.startsWith("e2ee_")) this.e2ee?.handle(event as E2EEServerEvent);
    };
    ws.send(JSON.stringify({ type: "voice_state_update", channelId, action: "join", e2ee: 1 }));
    const self = this.spec.userId;
    const sink: KeySink = {
      // This test watches nothing on the desktop's side; voice is the voice test's.
      setRemoteKey: () => undefined,
      setOwnKey: (purpose, index, key) => {
        // A native stream's frames use the member's own screen key (docs/E2EE.md, "Native stream").
        if (purpose !== "screen") return;
        this.ownScreen = { index, key };
        if (this.sharing === "stream") void this.screenKeys?.setKey(`${self}-stream`, index, key);
      },
    };
    this.e2ee = new CallE2EE({ channelId, selfUserId: self, identity: this.identity, send: (e) => ws.send(JSON.stringify(e)), keys: sink });
    this.e2ee.subscribe((status) => {
      this.status = status;
      this.note(`e2ee ${status.state} epoch ${status.epoch}`);
    });
  }

  /** Shares a screen into the call's screen room, the way `kind` says. */
  async share(channelId: string, kind: Share) {
    this.sharing = kind;
    let url: string;
    let token: string;
    let identity: string;
    let encrypted: boolean;
    if (kind === "injected") {
      ({ url, token, identity, encrypted } = this.spec.livekit!);
    } else {
      const answer = await fetch(`${SERVER}/api/voice/token`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.spec.token}`, "content-type": "application/json" },
        body: JSON.stringify({ channelId, stream: kind === "stream" }),
      });
      if (!answer.ok) throw new Error(`voice token: ${answer.status} ${await answer.text()}`);
      const grant = (await answer.json()) as { screenUrl: string; screenToken: string; streamToken?: string };
      url = grant.screenUrl;
      token = kind === "stream" ? grant.streamToken! : grant.screenToken;
      identity = kind === "stream" ? `${this.spec.userId}-stream` : this.spec.userId;
      encrypted = kind === "stream" || kind === "badKey";
    }
    if (encrypted) {
      this.screenKeys = new FluxKeyProvider();
      this.worker = new Worker("/e2ee-worker.js", { type: "module" });
      // Keys of its own: the badly keyed member and the injected one decrypt with nothing the call has.
      if (kind !== "stream") await randomKeys(this.screenKeys, identity);
      else if (this.ownScreen) await this.screenKeys.setKey(identity, this.ownScreen.index, this.ownScreen.key);
    }
    const room = new Room({
      adaptiveStream: false,
      dynacast: false,
      ...(encrypted && this.screenKeys && this.worker && { e2ee: { keyProvider: this.screenKeys, worker: this.worker } }),
    });
    this.screen = room;
    room.on(RoomEvent.EncryptionError, (error) => this.note(`encryption error: ${error.message}`));
    room.on(RoomEvent.ParticipantAttributesChanged, (_changed, participant) => {
      this.attributes[participant.identity] = { ...participant.attributes };
    });
    room.on(RoomEvent.ParticipantConnected, (participant) => {
      this.attributes[participant.identity] = { ...participant.attributes };
    });
    if (encrypted) await room.setE2EEEnabled(true);
    await room.connect(url, token, { autoSubscribe: false });
    for (const p of room.remoteParticipants.values()) this.attributes[p.identity] = { ...p.attributes };
    if (kind === "stream") this.note(`streaming as ${identity} with key ${this.ownScreen?.index ?? "none"}`);
    const video = pattern(1280, 720);
    await room.localParticipant.publishTrack(video, {
      source: Track.Source.ScreenShare,
      videoCodec: "h264",
      simulcast: false,
      videoEncoding: { maxBitrate: 2_500_000, maxFramerate: 30 },
    } as never);
    const sound = await tone(kind === "stream" ? 784 : 440);
    await room.localParticipant.publishTrack(sound, { source: Track.Source.ScreenShareAudio, red: false, dtx: false });
    this.published = [...room.localParticipant.trackPublications.values()].map((p) => `${p.source}:${p.isEncrypted ? "e2ee" : "clear"}`);
    this.note(`sharing (${kind}) as ${identity}: ${this.published.join(", ")}`);
  }

  async stopSharing() {
    for (const publication of this.screen?.localParticipant.trackPublications.values() ?? []) {
      if (publication.track) await this.screen?.localParticipant.unpublishTrack(publication.track as LocalTrack);
    }
    await this.screen?.disconnect();
    this.screen = null;
    this.worker?.terminate();
    this.worker = null;
    this.sharing = null;
  }

  playSound(soundId: string) {
    this.ws?.send(JSON.stringify({ type: "play_sound", channelId: this.channelId, soundId }));
  }

  async leave() {
    await this.stopSharing();
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "voice_state_update", channelId: this.channelId, action: "leave" }));
    }
    this.e2ee?.dispose();
    this.e2ee = null;
    this.status = null;
    this.ws?.close();
    this.ws = null;
  }

  report() {
    return {
      name: this.spec.name,
      userId: this.spec.userId,
      fingerprint: this.fingerprint,
      e2ee: this.status?.state ?? null,
      epoch: this.status?.epoch ?? null,
      roster: this.status?.roster ?? [],
      occupants: this.occupants,
      sharing: this.sharing,
      published: this.published,
      sounds: this.sounds,
      attributes: this.attributes,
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
    const command = (await (await fetch("/command")).json()) as { peer?: string; action?: string; channelId?: string; kind?: Share; soundId?: string; id?: number };
    const peer = command.peer ? peers.get(command.peer) : undefined;
    let error: string | null = null;
    try {
      if (peer && command.action === "join" && command.channelId) await peer.join(command.channelId);
      if (peer && command.action === "share" && command.channelId && command.kind) await peer.share(command.channelId, command.kind);
      if (peer && command.action === "unshare") await peer.stopSharing();
      if (peer && command.action === "sound" && command.soundId) peer.playSound(command.soundId);
      if (peer && command.action === "leave") await peer.leave();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (command.id !== undefined) await fetch("/done", { method: "POST", body: JSON.stringify({ id: command.id, error }) });
  }
}

void main();
