import type { Room } from "livekit-client";
import type { Channel, ListeningSession, MemberWithUser, QueueItem, SoundboardSound, SpotifyTrack } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import type { SpotifyPlayerState } from "@/stores/spotify/types.js";

/** Fixture data for the voice fixture page (dev only). Nothing here reaches a server. */

export const SERVER_ID = "srv-fixture";
export const LOCAL_ID = "noah";
export const PHOTO = "/banners/wyrm_manuscript.jpg";

export const CHANNEL: Channel = {
  id: "vc-fixture", serverId: SERVER_ID, name: "Lounge", type: "voice", bitrate: null, parentId: null,
  position: 0, isRoom: false, creatorId: null, isLocked: false, createdAt: "",
};

const NAMES: [string, string][] = [
  [LOCAL_ID, "noah"], ["tim", "Tim Smiley"], ["ada", "ada"], ["maren", "Maren Holt"], ["jules", "jules"],
  ["priya", "Priya N"], ["oskar", "oskar"], ["lena", "Lena Voss"], ["kai", "kai"], ["sam", "Sam Ortega"],
  ["ines", "Ines"], ["theo", "theo_b"],
];

/** The first `n` people, with a mix of states: Tim muted, Maren deafened, oskar still connecting. */
export function people(n: number): { users: VoiceUser[]; connecting: string[] } {
  const users = NAMES.slice(0, n).map(([userId, username]) => ({
    userId,
    username,
    isMuted: userId === "tim" || userId === "maren" || userId === "kai",
    isDeafened: userId === "maren",
  }));
  return { users: users.filter((u) => u.userId !== "oskar"), connecting: users.some((u) => u.userId === "oskar") ? ["oskar"] : [] };
}

export function members(): MemberWithUser[] {
  return NAMES.map(([userId, username]) => ({
    userId, username, serverId: SERVER_ID, role: "member", joinedAt: "",
    image: userId === LOCAL_ID || userId === "lena" ? PHOTO : null,
    ringStyle: "default", ringSpin: false, steamId: null, ringPatternSeed: null,
    bannerCss: null, bannerPatternSeed: null,
  }) as MemberWithUser);
}

export function displayName(userId: string): string {
  return NAMES.find(([id]) => id === userId)?.[1] ?? userId;
}

// ── Album art: flat, generated, no network ──

function art(bg: string, fg: string, shape: "circle" | "bars" | "square" | "ring"): string {
  const shapes = {
    circle: `<circle cx="150" cy="150" r="78" fill="${fg}"/>`,
    bars: `<rect x="60" y="70" width="180" height="22" fill="${fg}"/><rect x="60" y="139" width="180" height="22" fill="${fg}"/><rect x="60" y="208" width="120" height="22" fill="${fg}"/>`,
    square: `<rect x="86" y="86" width="128" height="128" fill="none" stroke="${fg}" stroke-width="14"/>`,
    ring: `<circle cx="150" cy="150" r="90" fill="none" stroke="${fg}" stroke-width="10"/><circle cx="150" cy="150" r="18" fill="${fg}"/>`,
  };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300"><rect width="300" height="300" fill="${bg}"/>${shapes[shape]}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export const ART = {
  current: art("#2b2f36", "#d8c7a3", "circle"),
  a: art("#3a2a2a", "#e0dcd4", "bars"),
  b: art("#1f3036", "#9fd6d0", "square"),
  c: art("#34302a", "#c9a86a", "ring"),
  d: art("#262a33", "#b7bdc9", "circle"),
};

export const SESSION: ListeningSession = {
  id: "ls-fixture", voiceChannelId: CHANNEL.id, hostUserId: LOCAL_ID, currentTrackPositionMs: 0,
  isPlaying: 1, createdAt: "", updatedAt: "",
};

export const PLAYER_STATE: SpotifyPlayerState = {
  paused: false,
  position: 94_000,
  duration: 241_000,
  track_window: {
    current_track: {
      uri: "spotify:track:fixture", name: "Northern Lights", artists: [{ name: "Halcyon Drift" }],
      album: { name: "Low Orbit", images: [{ url: ART.current }] }, duration_ms: 241_000,
    },
  },
};

function queueItem(id: string, name: string, artist: string, image: string, source: string, position: number): QueueItem {
  return {
    id, sessionId: SESSION.id, trackUri: `spotify:track:${id}`, trackName: name, trackArtist: artist,
    trackImageUrl: image, trackDurationMs: 200_000, addedByUserId: "tim", position, createdAt: "", source,
  };
}

export const QUEUE: QueueItem[] = [
  queueItem("q1", "Glass Harbor", "Mira Okafor", ART.a, "spotify", 0),
  queueItem("q2", "Live at the Roundhouse (full set)", "The Night Office", ART.b, "youtube", 1),
  queueItem("q3", "Paper Engines", "Lowfield", ART.c, "spotify", 2),
];

function track(uri: string, name: string, artist: string, image: string): SpotifyTrack {
  return { uri, name, artists: [{ name: artist }], album: { name: "", images: [{ url: image, width: 64, height: 64 }] }, duration_ms: 200_000 };
}

export const SEARCH_RESULTS: SpotifyTrack[] = [
  track("spotify:track:s1", "Northern Lights", "Halcyon Drift", ART.current),
  track("spotify:track:s2", "Northern Lights (Live)", "Halcyon Drift", ART.d),
  track("spotify:track:s3", "Northern", "Oda Lind", ART.c),
];

function sound(id: string, name: string, emoji: string | null, creatorUsername: string, favorited = false, volume = 0.8): SoundboardSound {
  return {
    id, serverId: SERVER_ID, name, emoji, audioAttachmentId: `att-${id}`, audioFilename: `${id}.wav`,
    volume, createdBy: creatorUsername, creatorUsername, createdAt: "", favorited,
  };
}

export const SOUNDS: SoundboardSound[] = [
  sound("s1", "Airhorn", "📯", LOCAL_ID, true),
  sound("s2", "Drumroll", "🥁", LOCAL_ID),
  sound("s3", "Bruh", null, LOCAL_ID, false, 0.6),
  sound("s4", "Crickets", "🦗", "Tim Smiley", true),
  sound("s5", "Sad trombone", "🎺", "Tim Smiley"),
  sound("s6", "Applause", "👏", "Tim Smiley", false, 1),
  sound("s7", "Rimshot", null, "ada"),
  sound("s8", "Wow", "😮", "ada"),
  sound("s9", "Ding", "🔔", "ada"),
  sound("s10", "Vine boom", "💥", "Maren Holt", true),
];

// ── A fake screen share: a canvas painted like a desktop, streamed into the video elements ──

let screen: MediaStream | null = null;

function paintScreen(ctx: CanvasRenderingContext2D, t: number) {
  const W = 1920;
  const H = 1080;
  ctx.fillStyle = "#1b1d22";
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "#24272e";
  ctx.fillRect(0, 0, W, 44);
  ctx.fillRect(0, 44, 300, H - 44);
  ctx.fillStyle = "#2c3038";
  for (let i = 0; i < 14; i++) ctx.fillRect(28, 90 + i * 38, 160 + ((i * 53) % 90), 14);
  const palette = ["#c678dd", "#61afef", "#98c379", "#e5c07b", "#abb2bf", "#56b6c2"];
  for (let line = 0; line < 30; line++) {
    let x = 360 + ((line * 37) % 4) * 32;
    const y = 96 + line * 31;
    ctx.fillStyle = "#4b5263";
    ctx.fillRect(320, y, 18, 12);
    for (let w = 0; w < 1 + ((line * 7) % 5); w++) {
      const len = 50 + ((line * 31 + w * 17) % 160);
      ctx.fillStyle = palette[(line + w) % palette.length];
      ctx.fillRect(x, y, len, 12);
      x += len + 16;
    }
  }
  // A blinking caret, so the stream keeps producing frames.
  if (Math.floor(t / 530) % 2 === 0) {
    ctx.fillStyle = "#e5e9f0";
    ctx.fillRect(900, 96 + 12 * 31 - 4, 3, 20);
  }
}

export function screenStream(): MediaStream {
  if (screen) return screen;
  const canvas = document.createElement("canvas");
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext("2d")!;
  const draw = (t: number) => {
    paintScreen(ctx, t);
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
  paintScreen(ctx, 0);
  screen = canvas.captureStream(30);
  return screen;
}

/** Enough of a LiveKit track to attach the fake screen to a <video>. */
const fakeScreenTrack = {
  attach(video: HTMLVideoElement) {
    video.muted = true;
    video.srcObject = screenStream();
    void video.play().catch(() => {});
    return video;
  },
  detach(video?: HTMLVideoElement) {
    if (video) video.srcObject = null;
    return [];
  },
  /** A viewer's receive stats: HEVC, hardware decoded, a few ms in the jitter buffer. */
  async getRTCStatsReport() {
    return new Map<string, unknown>([
      ["c1", { type: "codec", id: "c1", mimeType: "video/H265" }],
      ["in", {
        type: "inbound-rtp", kind: "video", codecId: "c1", framesDecoded: 600, totalDecodeTime: 1.2,
        jitterBufferEmittedCount: 600, jitterBufferDelay: 2.4,
      }],
    ]) as unknown as RTCStatsReport;
  },
};

const fakeScreenPublication = {
  track: fakeScreenTrack,
  /** Several layers (simulcast), for the viewer quality menu: `?layers=1`. */
  simulcasted: new URLSearchParams(location.search).get("layers") === "1",
  setVideoDimensions() {},
  setVideoQuality() {},
};

/** Microphone stats: a healthy connection (24 ms, 0.4% loss) or a poor one (342 ms, 7.8%). */
function micStats(quality: "good" | "poor"): Map<string, unknown> {
  const poor = quality === "poor";
  return new Map<string, unknown>([
    ["cp", { type: "candidate-pair", nominated: true, state: "succeeded", currentRoundTripTime: poor ? 0.342 : 0.024 }],
    ["rin", { type: "remote-inbound-rtp", kind: "audio", fractionLost: poor ? 0.078 : 0.004, roundTripTime: poor ? 0.35 : 0.025, jitter: poor ? 0.041 : 0.0031 }],
  ]);
}

/**
 * Enough of a LiveKit Room for the call view: identities, every sharer's screen share track, and
 * microphone stats for the connection readout.
 */
export function fakeRoom(sharers: string[], quality: "good" | "poor" = "good"): Room {
  const participant = (identity: string) => ({
    identity,
    getTrackPublication: (source: string) => {
      if (source === "screen_share" && sharers.includes(identity)) return fakeScreenPublication;
      if (source === "microphone" && identity === LOCAL_ID) {
        return { track: { sender: { getStats: async () => micStats(quality) } } };
      }
      return undefined;
    },
  });
  const remote = new Map(NAMES.filter(([id]) => id !== LOCAL_ID).map(([id]) => [id, participant(id)]));
  const room = {
    localParticipant: participant(LOCAL_ID),
    remoteParticipants: remote,
    engine: {},
    on: () => room,
    off: () => room,
  };
  return room as unknown as Room;
}
