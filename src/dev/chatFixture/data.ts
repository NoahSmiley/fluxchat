import type { Attachment, Channel, DMMessage, Embed, MemberWithUser, Message, SessionUser } from "@/types/shared.js";
import { LINKS_CHANNEL_ID } from "./embeds.js";
import type { ReactionsByMessage } from "@/stores/chat/types.js";

/**
 * Fixture data for /__chat: a server with a few people and a channel whose history covers every
 * state the chat list draws. Times are relative to now, so "Today" and "Yesterday" stay true.
 */

export const SERVER_ID = "fx-server";
export const CHANNEL_ID = "fx-general";
export const OTHER_CHANNEL_ID = "fx-design";
export const DM_ID = "fx-dm-tim";

export const SELF: SessionUser = {
  id: "fx-noah", email: "noah@example.com", username: "noah", image: null, ringStyle: "default", ringSpin: false, status: "online",
};

function member(userId: string, username: string, role: MemberWithUser["role"] = "member"): MemberWithUser {
  return {
    userId, serverId: SERVER_ID, role, joinedAt: "2025-06-01T12:00:00Z", username, image: null,
    ringStyle: "default", ringSpin: false, steamId: null, ringPatternSeed: null, bannerCss: null, bannerPatternSeed: null,
  };
}

export const MEMBERS: MemberWithUser[] = [
  member("fx-noah", "noah", "owner"),
  member("fx-tim", "tim", "admin"),
  member("fx-maya", "maya"),
  member("fx-jordan", "jordan"),
  member("fx-sam", "sam"),
];

export const STATUSES = { "fx-noah": "online", "fx-tim": "online", "fx-maya": "idle", "fx-jordan": "dnd", "fx-sam": "offline" } as const;

export const CHANNELS: Channel[] = [
  { id: CHANNEL_ID, serverId: SERVER_ID, name: "general", type: "text", bitrate: null, parentId: null, position: 0, isRoom: false, creatorId: null, isLocked: false, createdAt: "2025-06-01T12:00:00Z" },
  { id: OTHER_CHANNEL_ID, serverId: SERVER_ID, name: "design", type: "text", bitrate: null, parentId: null, position: 1, isRoom: false, creatorId: null, isLocked: false, createdAt: "2025-06-01T12:00:00Z" },
  { id: LINKS_CHANNEL_ID, serverId: SERVER_ID, name: "links", type: "text", bitrate: null, parentId: null, position: 2, isRoom: false, creatorId: null, isLocked: false, createdAt: "2025-06-01T12:00:00Z" },
];

/** A local time `daysAgo` days back, at "HH:MM". */
function at(daysAgo: number, time: string): string {
  const [h, m] = time.split(":").map(Number);
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(h, m, 0, 0);
  return d.toISOString();
}

/**
 * A time earlier today, about `minutesAgo` back. Just after midnight there isn't that much of
 * today yet, so the times squeeze toward midnight, keeping their order.
 */
function today(minutesAgo: number): string {
  const now = Date.now();
  const midnight = new Date().setHours(0, 0, 0, 0);
  return new Date(Math.max(now - minutesAgo * 60_000, midnight + (200 - minutesAgo) * 6_000)).toISOString();
}

function svgData(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** A stand-in photo: a ridge line at dusk. */
const PHOTO = svgData(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="760" viewBox="0 0 1200 760">
<rect width="1200" height="760" fill="#1d2430"/><rect y="0" width="1200" height="420" fill="#2c3646"/>
<circle cx="860" cy="250" r="64" fill="#c9b48a" opacity="0.85"/>
<path d="M0 520 L180 380 L300 450 L470 300 L620 430 L760 340 L930 470 L1080 380 L1200 440 V760 H0Z" fill="#141a22"/>
<path d="M0 600 L220 500 L420 580 L640 480 L860 590 L1040 520 L1200 570 V760 H0Z" fill="#0d1117"/></svg>`);

const DIAGRAM = svgData(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
<rect width="640" height="360" fill="#16181c"/><g stroke="#3a3f47" stroke-width="2" fill="none">
<rect x="40" y="60" width="160" height="90" rx="10"/><rect x="240" y="60" width="160" height="90" rx="10"/><rect x="440" y="60" width="160" height="90" rx="10"/>
<path d="M200 105 H240 M400 105 H440"/><rect x="140" y="210" width="360" height="100" rx="10"/></g>
<g fill="#8b9099" font-family="sans-serif" font-size="18"><text x="72" y="112">capture</text><text x="282" y="112">denoise</text><text x="480" y="112">encode</text><text x="262" y="266">LiveKit room</text></g></svg>`);

const PREVIEW_IMAGE = svgData(`<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
<rect width="160" height="160" fill="#20242b"/><path d="M30 110 L70 60 L100 95 L120 75 L140 110Z" fill="#3b4350"/><circle cx="112" cy="48" r="12" fill="#8b9099"/></svg>`);

export const FILE_URLS: Record<string, string> = {
  "fx-att-photo": PHOTO,
  "fx-att-diagram": DIAGRAM,
  "fx-att-pending-image": PHOTO,
};

/** Embeds asked for per link (this history predates server-side embeds), with their media. */
export const LINK_EMBEDS: Record<string, Embed> = {
  "https://livekit.io/blog/noise-cancellation": {
    url: "https://livekit.io/blog/noise-cancellation",
    kind: "article",
    provider: { name: "livekit.io" },
    title: "Noise cancellation that runs on the device",
    description: "How a small recurrent model removes keyboards, fans and dogs from a voice track in under ten milliseconds, and what it costs on a laptop CPU.",
    thumbnail: { id: "fx-em-livekit", url: "https://livekit.io/blog/og.png", width: 160, height: 160 },
  },
};
export const LINK_EMBED_MEDIA: Record<string, string> = { "fx-em-livekit": PREVIEW_IMAGE };

const photo: Attachment = { id: "fx-att-photo", filename: "ridge-at-dusk.jpg", contentType: "image/jpeg", size: 1_843_200 };
const diagram: Attachment = { id: "fx-att-diagram", filename: "voice-pipeline.svg", contentType: "image/svg+xml", size: 4_210 };
const archive: Attachment = { id: "fx-att-zip", filename: "flux-0.5.3-macos-arm64.zip", contentType: "application/zip", size: 48_391_022 };
const notes: Attachment = { id: "fx-att-notes", filename: "release-notes.md", contentType: "text/markdown", size: 6_420 };

export const PENDING_ATTACHMENTS: Attachment[] = [
  { id: "fx-att-pending-image", filename: "screenshot-2026-12-03.png", contentType: "image/png", size: 912_384 },
  { id: "fx-att-pending-log", filename: "voice-debug.log", contentType: "text/plain", size: 38_112 },
];
export const UPLOAD_PROGRESS = { "screenshot-2026-12-03.png": 100, "voice-debug.log": 100, "session-capture.mov": 62 };

let n = 0;
function msg(senderId: string, createdAt: string, content: string, extra: Partial<Message> = {}): Message {
  n += 1;
  return { id: `fx-m${String(n).padStart(3, "0")}`, channelId: CHANNEL_ID, senderId, content, createdAt, ...extra };
}

export const MESSAGES: Message[] = [
  msg("fx-tim", at(5, "18:02"), "Anyone around tonight? Thinking of a long session after dinner."),
  msg("fx-maya", at(5, "18:04"), "I'm in after 9"),
  msg("fx-maya", at(5, "18:05"), "bringing the new mic, so tell me if I sound like a tin can"),
  msg("fx-noah", at(1, "21:40"), "Pushed 0.5.3. The double noise suppression is gone and the volume sliders finally do what they say."),
  msg("fx-noah", at(1, "21:41"), "Notes and the mac build are attached.", { attachments: [notes, archive] }),
  msg("fx-jordan", at(1, "21:58"), "Ran it for an hour. Latency sits around 38 ms for me, used to bounce to 90."),
  msg("fx-tim", at(1, "22:15"), "Here's what the pipeline looks like now, for anyone who asked", { attachments: [diagram] }),
  msg("fx-tim", at(1, "22:16"), "Good write-up on why the model runs locally: https://livekit.io/blog/noise-cancellation"),
  msg("fx-sam", today(185), "Took this on the walk back, the ridge was unreal", { attachments: [photo] }),
  msg("fx-maya", today(181), "that's going on my wall"),
  msg("fx-jordan", today(150), "If the client hangs on join, this is what I've been running:\n```sh\nRUST_LOG=flux_voice=debug ./flux --reset-audio-device\n```\nit drops the cached device and picks the default again."),
  msg("fx-noah", today(141), "Nice. The flag name is `--reset-audio-device`, and it's safe to leave on."),
  msg("fx-tim", today(96), "@noah can you look at the reaction picker on Windows? It opens off screen when the window is small."),
  msg("fx-noah", today(90), "> @tim: @\u2060noah can you look at the reaction picker on Windows? It opens off screen when the window is small.\nOn it. It should flip above the message when there's no room below."),
  msg("fx-maya", today(64), "Long one, sorry. I went through every setting in Voice and Audio with a friend who's new to it, and the things that tripped her up were: which input meter she was looking at, what the sensitivity slider actually does, why her own voice sounded different in the test, and where to find the push-to-talk key once she'd set it. None of it is broken, it's just a lot of words for something that should be one glance.", { editedAt: today(60) }),
  msg("fx-jordan", today(41), "@everyone game night moved to Friday, same time."),
  msg("fx-sam", today(23), "works for me 🎉"),
  msg("fx-tim", today(22), "👍👍"),
  msg("fx-maya", today(9), "@noah the new composer is so much calmer. Is the send button meant to light up only when there's text?"),
  msg("fx-tim", today(4), "Also @maya the search filters work with `from:` and `has:` now, try it"),
];

/** The last message you'd seen before opening: the unread divider goes after it. */
export const LAST_SEEN_ID = MESSAGES[15].id;

export const REACTIONS: ReactionsByMessage = {
  [MESSAGES[3].id]: [{ emoji: "🚀", userIds: ["fx-tim", "fx-maya", "fx-jordan"] }, { emoji: "🙏", userIds: ["fx-sam"] }],
  [MESSAGES[8].id]: [{ emoji: "😍", userIds: ["fx-maya", "fx-noah"] }, { emoji: "🏔️", userIds: ["fx-tim"] }],
  [MESSAGES[15].id]: [{ emoji: "👍", userIds: ["fx-noah", "fx-tim", "fx-maya", "fx-sam"] }],
  [MESSAGES[18].id]: [{ emoji: "💯", userIds: ["fx-tim"] }],
};

/** Typing in #general right now. */
export const TYPING = ["fx-tim", "fx-jordan"];

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

function dm(senderId: string, createdAt: string, text: string, id: string): DMMessage {
  return { id, dmChannelId: DM_ID, senderId, ciphertext: b64(text), mlsEpoch: 0, createdAt };
}

export const DM_OTHER = { id: "fx-tim", username: "tim", image: null };
export const DM_MESSAGES: DMMessage[] = [
  dm("fx-tim", at(2, "19:10"), "Did you get a chance to try the Windows build?", "fx-d1"),
  dm("fx-noah", at(2, "19:31"), "Yes, the installer is fine. The tray icon is blurry at 150% scaling though.", "fx-d2"),
  dm("fx-tim", at(2, "19:32"), "I'll export it at 2x", "fx-d3"),
  dm("fx-tim", today(30), "Here's the icon set: https://livekit.io/blog/noise-cancellation", "fx-d4"),
  dm("fx-noah", today(12), "> tim: I'll export it at 2x\nThanks, that fixed it. Shipping tonight.", "fx-d5"),
];
