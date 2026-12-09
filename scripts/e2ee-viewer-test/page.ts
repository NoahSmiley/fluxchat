// The headless viewer test's page (run.mjs): the desktop app's screen share viewer, built from the
// app's own code (its key provider, the verified-frames gate, the patched worker), watching a
// screen room on a private LiveKit where six publishers share their screens:
//
//   carol    a member, encrypted with her current key: shown (the control)
//   mallory  no encryption at all: never shown, never decoded
//   bob      a member whose frames go out in clear on a track marked encrypted, with a second
//            track marked unencrypted to make the viewer stop decrypting him (the server's lie,
//            acted out by a client): never shown, never decoded
//   dave     left the group; his old key was destroyed: never shown, never decoded
//   erin     left the group, but her old key still decrypts (as if it hadn't been destroyed):
//            decoded, never shown
//   frank    a member sending under a key that isn't live (two epochs back): decoded, never shown
//
// Besides the gate, every screen share is also attached to a probe <video> of its own, bypassing
// it, to see what the worker let through to the decoder. The page reports to the harness.
import { Room, RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication } from "livekit-client";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { VerifiedFrames, registerVerifiedFrames } from "@/lib/e2ee/verified-frames.js";
import { screenKeyIdentities, screenSenderOf } from "@/stores/voice/stream-identity.js";
import { followVerifiedScreenShare } from "@/stores/voice/verified-screen-share.js";

interface Config {
  url: string;
  room: string;
  tokens: Record<string, string>;
  /** Whether the viewer's worker is the patched one. */
  patched: boolean;
}

type Who = "carol" | "mallory" | "bob" | "dave" | "erin" | "frank";
const PUBLISHERS: Who[] = ["carol", "mallory", "bob", "dave", "erin", "frank"];

const EPOCH = 1;
const KEYS: Record<string, { index: number; byte: number }> = {
  carol: { index: EPOCH % 16, byte: 0x0c },
  bob: { index: EPOCH % 16, byte: 0x0b },
  dave: { index: 0, byte: 0x0d },
  erin: { index: EPOCH % 16, byte: 0x0e },
  frank: { index: 15, byte: 0x0f },
};
const keyBytes = (byte: number) => new Uint8Array(32).fill(byte);

const log = (...parts: unknown[]) => {
  console.log("[viewer-test]", ...parts);
  void fetch("/log", { method: "POST", body: parts.map(String).join(" ") });
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A canvas that keeps changing, as a screen would, captured as a video track. */
function screen(label: string): MediaStreamTrack {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 180;
  const g = canvas.getContext("2d")!;
  let n = 0;
  setInterval(() => {
    g.fillStyle = `hsl(${(n * 7) % 360} 70% 50%)`;
    g.fillRect(0, 0, 320, 180);
    g.fillStyle = "#000";
    g.font = "32px sans-serif";
    g.fillText(`${label} ${n++}`, 20, 100);
  }, 33);
  return canvas.captureStream(30).getVideoTracks()[0];
}

/** A publisher's room, encrypting with `key` through livekit-client's own (unpatched) worker. */
async function publisher(config: Config, who: Who): Promise<Room> {
  const key = KEYS[who];
  let worker: Worker | null = null;
  let room: Room;
  if (key) {
    const keyProvider = new FluxKeyProvider();
    await keyProvider.setKey(who, key.index, keyBytes(key.byte));
    worker = new Worker("/e2ee-worker.js", { type: "module" });
    room = new Room({ e2ee: { keyProvider, worker } });
    await room.setE2EEEnabled(true);
  } else {
    room = new Room();
  }
  await room.connect(config.url, config.tokens[who]);
  await room.localParticipant.publishTrack(screen(who), { source: Track.Source.ScreenShare, simulcast: false });
  if (who === "bob" && worker) {
    // The track went out marked encrypted; from here its frames go out as they are...
    worker.postMessage({ kind: "enable", data: { enabled: false, participantIdentity: who } });
    // ...and a second track marked unencrypted tells every viewer's livekit-client to stop
    // decrypting bob altogether.
    (room.localParticipant as unknown as { encryptionType: number }).encryptionType = 0;
    await room.localParticipant.publishTrack(screen("bob camera"), { source: Track.Source.Camera, simulcast: false });
  }
  log(`${who} publishing`);
  return room;
}

interface Seen {
  /** The gate offered a publication for this sender. */
  shown: boolean;
  /** Frames painted in the gated <video>. */
  shownFrames: number;
  /** What the probe (bypassing the gate) measured of the screen share track. */
  packetsReceived: number;
  framesDecoded: number;
  /** The worker said it decrypted this sender's screen share. */
  decryptedReports: number[];
}

async function inboundStats(track: RemoteTrack): Promise<{ packetsReceived: number; framesDecoded: number }> {
  const report = await track.receiver?.getStats();
  let packetsReceived = 0;
  let framesDecoded = 0;
  report?.forEach((s) => {
    if (s.type === "inbound-rtp" && s.kind === "video") {
      packetsReceived += s.packetsReceived ?? 0;
      framesDecoded += s.framesDecoded ?? 0;
    }
  });
  return { packetsReceived, framesDecoded };
}

function countFrames(video: HTMLVideoElement, onFrame: () => void) {
  const tick = () => {
    onFrame();
    video.requestVideoFrameCallback(tick);
  };
  video.requestVideoFrameCallback(tick);
}

async function main() {
  const config = (await (await fetch("/config")).json()) as Config;
  log(`viewer with the ${config.patched ? "patched" : "unpatched"} worker`);

  // The viewer: as the app's screen room (stores/voice/session.ts, e2ee.ts).
  const keys = new FluxKeyProvider();
  const frames = new VerifiedFrames(screenSenderOf);
  const worker = new Worker(config.patched ? "/e2ee-worker.patched.js" : "/e2ee-worker.js", { type: "module" });
  frames.watch(worker);
  const reports: Record<string, number[]> = {};
  worker.addEventListener("message", (event: MessageEvent) => {
    const m = event.data as { kind?: string; data?: { participantIdentity: string; keyIndex: number } };
    if (m?.kind === "fluxDecrypted" && m.data) (reports[m.data.participantIdentity] ??= []).push(m.data.keyIndex);
  });
  const viewer = new Room({ adaptiveStream: false, e2ee: { keyProvider: keys, worker } });
  registerVerifiedFrames(viewer, frames);

  // The call: everyone's keys as the group gave them; dave and erin have left it.
  for (const who of ["bob", "carol", "dave"] as const) {
    for (const id of screenKeyIdentities(who)) await keys.setKey(id, KEYS[who].index, keyBytes(KEYS[who].byte));
  }
  const members = ["me", "bob", "carol", "frank"];
  // At rest: only the executed epoch is live (docs/E2EE.md, "The key schedule").
  frames.setGroup({ epoch: EPOCH, members, liveEpochs: [EPOCH] });
  await keys.retain([EPOCH], members.flatMap((m) => screenKeyIdentities(m)));
  // Keys the ring still holds, as if they hadn't been destroyed: erin's (she left) and frank's
  // from two epochs back. Only the gate stands in their way.
  await keys.setKey("erin", KEYS.erin.index, keyBytes(KEYS.erin.byte));
  await keys.setKey("frank", KEYS.frank.index, keyBytes(KEYS.frank.byte));

  await viewer.setE2EEEnabled(true);
  await viewer.connect(config.url, config.tokens.me);
  log("viewer connected");

  const seen: Record<string, Seen> = {};
  const probes = new Map<string, RemoteTrack>();
  for (const who of PUBLISHERS) {
    const entry: Seen = { shown: false, shownFrames: 0, packetsReceived: 0, framesDecoded: 0, decryptedReports: [] };
    seen[who] = entry;
    const video = document.createElement("video");
    video.muted = true;
    video.autoplay = true;
    document.body.append(video);
    countFrames(video, () => entry.shownFrames++);
    let shown: RemoteTrack | undefined;
    followVerifiedScreenShare(viewer, who, frames, (publication: RemoteTrackPublication | null) => {
      const track = publication?.track;
      if (track === shown) return;
      shown?.detach(video);
      track?.attach(video);
      shown = track;
      if (track) entry.shown = true;
      log(`${who}: ${track ? "shown" : "not shown"}`);
    });
  }
  viewer.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (publication.source !== Track.Source.ScreenShare) return;
    // The probe: straight to a <video>, past the gate, to see what reaches the decoder.
    const probe = document.createElement("video");
    probe.muted = true;
    probe.autoplay = true;
    document.body.append(probe);
    track.attach(probe);
    probes.set(participant.identity, track);
  });

  const rooms: Room[] = [];
  for (const who of PUBLISHERS) rooms.push(await publisher(config, who));

  // Long enough for every stream to arrive, decrypt (or not) and paint.
  await sleep(12_000);
  for (const who of PUBLISHERS) {
    const track = probes.get(who);
    if (track) Object.assign(seen[who], await inboundStats(track));
    seen[who].decryptedReports = reports[who] ?? [];
  }
  log("done", JSON.stringify(seen));
  await fetch("/report", { method: "POST", body: JSON.stringify({ seen, subscribed: [...probes.keys()] }) });
  for (const room of [viewer, ...rooms]) await room.disconnect();
}

main().catch(async (err) => {
  log("failed", err instanceof Error ? err.stack : String(err));
  await fetch("/report", { method: "POST", body: JSON.stringify({ error: String(err) }) });
});
