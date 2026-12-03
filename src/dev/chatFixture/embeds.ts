import type { Embed, EmbedMedia, Message } from "@/types/shared.js";
import gifLoop from "./media/gif-loop.mp4";
import clip from "./media/clip.mp4";

/**
 * Fixture embeds for /__chat?embeds=1: a #links channel with one message per kind of embed the
 * server makes (articles, summaries, YouTube, X, GitHub, Reddit, Spotify, Twitch, GIFs, images,
 * video, several in one message, a suppressed link, and media that fail to load). Media are
 * stand-in art served from data URLs in place of the media proxy.
 */

export const LINKS_CHANNEL_ID = "fx-links";

function svg(width: number, height: number, body: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`,
  )}`;
}

/** A landscape: sky, sun, two ridges, in a given palette. */
function landscape(w: number, h: number, sky: string, far: string, near: string, sun: string): string {
  const y = (f: number) => Math.round(h * f);
  const x = (f: number) => Math.round(w * f);
  return svg(w, h, `<rect width="${w}" height="${h}" fill="${sky}"/>
<circle cx="${x(0.7)}" cy="${y(0.32)}" r="${Math.round(Math.min(w, h) * 0.09)}" fill="${sun}"/>
<path d="M0 ${y(0.68)} L${x(0.15)} ${y(0.5)} L${x(0.27)} ${y(0.6)} L${x(0.42)} ${y(0.42)} L${x(0.55)} ${y(0.58)} L${x(0.68)} ${y(0.47)} L${x(0.82)} ${y(0.62)} L${x(0.93)} ${y(0.52)} L${w} ${y(0.58)} V${h} H0Z" fill="${far}"/>
<path d="M0 ${y(0.8)} L${x(0.2)} ${y(0.7)} L${x(0.38)} ${y(0.78)} L${x(0.58)} ${y(0.66)} L${x(0.78)} ${y(0.79)} L${w} ${y(0.72)} V${h} H0Z" fill="${near}"/>`);
}

/** A bridge over water, for the article. */
function bridge(w: number, h: number): string {
  const deck = Math.round(h * 0.55);
  let piers = "";
  for (let i = 0; i < 7; i++) {
    const px = Math.round(w * (0.08 + i * 0.14));
    piers += `<rect x="${px}" y="${deck}" width="${Math.round(w * 0.018)}" height="${h - deck}" fill="#1b232d"/>`;
  }
  return svg(w, h, `<rect width="${w}" height="${h}" fill="#3a4a5c"/>
<rect y="${Math.round(h * 0.6)}" width="${w}" height="${h}" fill="#22303d"/>
<circle cx="${Math.round(w * 0.22)}" cy="${Math.round(h * 0.25)}" r="${Math.round(h * 0.07)}" fill="#d8c9a3" opacity="0.9"/>
<rect y="${deck - Math.round(h * 0.03)}" width="${w}" height="${Math.round(h * 0.035)}" fill="#151c24"/>
${piers}
<path d="M0 ${Math.round(h * 0.75)} Q ${w / 2} ${Math.round(h * 0.7)} ${w} ${Math.round(h * 0.76)}" stroke="#4d6175" stroke-width="3" fill="none" opacity="0.6"/>`);
}

/** A stage with a speaker, for the YouTube still. */
function talk(w: number, h: number): string {
  return svg(w, h, `<rect width="${w}" height="${h}" fill="#101318"/>
<ellipse cx="${w * 0.5}" cy="${h * 0.95}" rx="${w * 0.42}" ry="${h * 0.18}" fill="#1d232c"/>
<circle cx="${w * 0.5}" cy="${h * 0.05}" r="${h * 0.6}" fill="#c9b48a" opacity="0.08"/>
<rect x="${w * 0.08}" y="${h * 0.12}" width="${w * 0.48}" height="${h * 0.5}" rx="${h * 0.02}" fill="#232b36"/>
<g fill="#3e4a5a"><rect x="${w * 0.12}" y="${h * 0.2}" width="${w * 0.3}" height="${h * 0.04}"/><rect x="${w * 0.12}" y="${h * 0.3}" width="${w * 0.38}" height="${h * 0.025}"/><rect x="${w * 0.12}" y="${h * 0.36}" width="${w * 0.34}" height="${h * 0.025}"/><rect x="${w * 0.12}" y="${h * 0.42}" width="${w * 0.36}" height="${h * 0.025}"/></g>
<circle cx="${w * 0.74}" cy="${h * 0.42}" r="${h * 0.08}" fill="#8b9099"/>
<path d="M${w * 0.64} ${h * 0.9} Q ${w * 0.74} ${h * 0.5} ${w * 0.84} ${h * 0.9}Z" fill="#596270"/>`);
}

/** A square avatar: a solid ground and a simple mark. */
function avatar(size: number, ground: string, mark: string, shape: "ring" | "bars" | "dot" | "wave"): string {
  const s = size;
  const shapes = {
    ring: `<circle cx="${s / 2}" cy="${s / 2}" r="${s * 0.26}" fill="none" stroke="${mark}" stroke-width="${s * 0.09}"/>`,
    bars: `<rect x="${s * 0.28}" y="${s * 0.3}" width="${s * 0.12}" height="${s * 0.4}" fill="${mark}"/><rect x="${s * 0.46}" y="${s * 0.22}" width="${s * 0.12}" height="${s * 0.56}" fill="${mark}"/><rect x="${s * 0.64}" y="${s * 0.36}" width="${s * 0.08}" height="${s * 0.28}" fill="${mark}"/>`,
    dot: `<circle cx="${s / 2}" cy="${s / 2}" r="${s * 0.2}" fill="${mark}"/>`,
    wave: `<path d="M${s * 0.18} ${s * 0.55} Q ${s * 0.34} ${s * 0.3} ${s * 0.5} ${s * 0.55} T ${s * 0.82} ${s * 0.55}" fill="none" stroke="${mark}" stroke-width="${s * 0.08}" stroke-linecap="round"/>`,
  };
  return svg(s, s, `<rect width="${s}" height="${s}" fill="${ground}"/>${shapes[shape]}`);
}

/** Album art: concentric bands. */
function cover(size: number): string {
  const s = size;
  return svg(s, s, `<rect width="${s}" height="${s}" fill="#e9dcc3"/>
<circle cx="${s * 0.5}" cy="${s * 0.62}" r="${s * 0.44}" fill="#c7553b"/>
<circle cx="${s * 0.5}" cy="${s * 0.62}" r="${s * 0.32}" fill="#e3a23b"/>
<circle cx="${s * 0.5}" cy="${s * 0.62}" r="${s * 0.2}" fill="#2a3b4a"/>
<rect x="${s * 0.08}" y="${s * 0.08}" width="${s * 0.4}" height="${s * 0.05}" fill="#2a3b4a"/>`);
}

const media: Record<string, string> = {};

function m(id: string, src: string, width: number, height: number, url: string, extra: Partial<EmbedMedia> = {}): EmbedMedia {
  media[id] = src;
  return { id, url, width, height, ...extra };
}

const icon = (id: string, ground: string, mark: string, shape: Parameters<typeof avatar>[3]) =>
  m(id, avatar(48, ground, mark, shape), 48, 48, `https://example.com/${id}.png`);

const article: Embed = {
  url: "https://www.harbourtimes.example/2026/12/02/bridge-volunteers",
  kind: "article",
  provider: { name: "The Harbour Times", url: "https://www.harbourtimes.example", icon: icon("fx-em-ht-icon", "#0a3d62", "#e9dcc3", "bars") },
  author: { name: "Ines Calder" },
  title: "Volunteers rebuild the old harbour bridge, plank by plank",
  description: "After two winters of storms closed it, a few dozen neighbours spent their weekends replacing 1,400 boards and every rusted bolt. It reopens on Saturday, and the council says it will now be maintained by the people who rebuilt it.",
  color: "#0a3d62",
  images: [m("fx-em-bridge", bridge(1200, 630), 1200, 630, "https://www.harbourtimes.example/img/bridge-1200.jpg")],
};

const youtube: Embed = {
  url: "https://www.youtube.com/watch?v=Zq3x9mK2pLw",
  kind: "video",
  provider: { name: "YouTube", url: "https://www.youtube.com" },
  author: { name: "Systems Conf", url: "https://www.youtube.com/@systemsconf" },
  title: "Noise suppression in 10 ms: shipping a recurrent model on every laptop",
  color: "#ff0000",
  images: [m("fx-em-yt", talk(1280, 720), 1280, 720, "https://i.ytimg.com/vi/Zq3x9mK2pLw/maxresdefault.jpg")],
  player: { kind: "youtube", src: "https://www.youtube-nocookie.com/embed/Zq3x9mK2pLw?autoplay=1&rel=0", width: 1280, height: 720 },
};

const tweet: Embed = {
  url: "https://x.com/linnea_builds/status/1863999211230011392",
  kind: "rich",
  author: {
    name: "Linnea Ostberg (@linnea_builds)",
    url: "https://x.com/linnea_builds",
    icon: m("fx-em-linnea", avatar(200, "#2f3b47", "#c9b48a", "wave"), 200, 200, "https://pbs.twimg.com/profile_images/1/linnea.jpg"),
  },
  description: "Finished the cabin roof before the snow.\n\nTwo weeks, one borrowed nail gun, and a lot of help from the neighbours. Photos from the last day:",
  color: "#1d9bf0",
  images: [
    m("fx-em-tw1", landscape(1200, 900, "#2c3646", "#1b222c", "#11161d", "#c9b48a"), 1200, 900, "https://pbs.twimg.com/media/a.jpg?name=large"),
    m("fx-em-tw2", landscape(1200, 900, "#4a5868", "#2d3743", "#1a2029", "#e5d7b5"), 1200, 900, "https://pbs.twimg.com/media/b.jpg?name=large"),
  ],
  fields: [
    { name: "Replies", value: "48", inline: true },
    { name: "Reposts", value: "312", inline: true },
    { name: "Likes", value: "4.1K", inline: true },
  ],
  footer: { text: "X" },
  timestamp: new Date(Date.now() - 5 * 3600_000).toISOString(),
};

const tweetVideo: Embed = {
  url: "https://x.com/fractal_daily/status/1864000211230011999",
  kind: "rich",
  author: {
    name: "Fractal Daily (@fractal_daily)",
    url: "https://x.com/fractal_daily",
    icon: m("fx-em-fractal", avatar(200, "#3a2f47", "#e3a23b", "ring"), 200, 200, "https://pbs.twimg.com/profile_images/2/f.jpg"),
  },
  description: "Today's zoom: 3 seconds into the seahorse valley.",
  color: "#1d9bf0",
  video: m("fx-em-tw-video", clip, 640, 360, "https://video.twimg.com/ext_tw_video/1/clip.mp4", {
    contentType: "video/mp4",
    poster: m("fx-em-tw-poster", landscape(640, 360, "#1d1630", "#2b2142", "#3a2d55", "#e3a23b"), 640, 360, "https://pbs.twimg.com/thumb.jpg"),
  }),
  footer: { text: "X" },
  timestamp: new Date(Date.now() - 26 * 3600_000).toISOString(),
};

const githubRepo: Embed = {
  url: "https://github.com/tauri-apps/tauri",
  kind: "rich",
  provider: { name: "GitHub", url: "https://github.com" },
  author: { name: "tauri-apps", url: "https://github.com/tauri-apps", icon: m("fx-em-tauri", avatar(460, "#1f2a33", "#ffc131", "ring"), 460, 460, "https://avatars.githubusercontent.com/u/54536011") },
  title: "tauri-apps/tauri",
  description: "Build smaller, faster, and more secure desktop and mobile applications with a web frontend.",
  fields: [
    { name: "Stars", value: "98.2K", inline: true },
    { name: "Forks", value: "3.1K", inline: true },
    { name: "Language", value: "Rust", inline: true },
  ],
};

const githubPull: Embed = {
  url: "https://github.com/tauri-apps/tauri/pull/16718",
  kind: "rich",
  provider: { name: "GitHub", url: "https://github.com" },
  author: { name: "amrbashir", url: "https://github.com/amrbashir", icon: m("fx-em-amr", avatar(460, "#2b3440", "#a3a6ad", "dot"), 460, 460, "https://avatars.githubusercontent.com/u/48618675") },
  title: "#16718 fix(bundler): handle NSIS publisher changes on upgrade",
  description: "The uninstaller looked up the old install under the new publisher name, so upgrades that changed the publisher left a second entry in Apps and Features.\nThis reads the previous publisher from the registry first.",
  color: "#8250df",
  fields: [
    { name: "Pull request", value: "Merged", inline: true },
    { name: "Repository", value: "tauri-apps/tauri", inline: true },
    { name: "Comments", value: "3", inline: true },
    { name: "Labels", value: "type: bug, scope: bundler", inline: true },
  ],
  timestamp: new Date(Date.now() - 6 * 3600_000).toISOString(),
};

const reddit: Embed = {
  url: "https://www.reddit.com/r/woodworking/comments/1h5k2mq/first_dovetails/",
  kind: "rich",
  provider: { name: "Reddit", url: "https://www.reddit.com" },
  author: { name: "u/quietjoinery on r/woodworking" },
  title: "First hand-cut dovetails. Not perfect, but they hold without glue",
  color: "#ff4500",
  images: [m("fx-em-reddit", landscape(1080, 1350, "#5b4636", "#3d2e23", "#2a1f17", "#e9c98f"), 1080, 1350, "https://i.redd.it/dovetails.jpeg")],
  footer: { text: "2,418 points · 96 comments" },
};

const spotify: Embed = {
  url: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
  kind: "rich",
  provider: { name: "Spotify", url: "https://open.spotify.com" },
  title: "Slow Harbour",
  description: "The Low Tides · Weather Systems · Song · 2025",
  color: "#1db954",
  thumbnail: m("fx-em-cover", cover(640), 640, 640, "https://i.scdn.co/image/cover"),
  player: { kind: "spotify", src: "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=generator&theme=0", width: 456, height: 80 },
};

const twitch: Embed = {
  url: "https://www.twitch.tv/lowlatency",
  kind: "link",
  provider: { name: "Twitch", url: "https://www.twitch.tv" },
  title: "lowlatency - Twitch",
  description: "Building a voice engine live, most weeknights. Rust, audio DSP, and the occasional bug hunt.",
  color: "#9146ff",
  thumbnail: m("fx-em-twitch", avatar(300, "#26203a", "#9146ff", "bars"), 300, 300, "https://static-cdn.jtvnw.net/jtv_user_pictures/lowlatency-300x300.png"),
};

const gif: Embed = {
  url: "https://tenor.com/view/life-cells-loop-gif-1234567",
  kind: "gifv",
  provider: { name: "Tenor" },
  title: "Cells Loop GIF",
  video: m("fx-em-gif", gifLoop, 480, 270, "https://media.tenor.com/x/cells.mp4", { contentType: "video/mp4" }),
};

const image: Embed = {
  url: "https://images.example.net/ridge-panorama.jpg",
  kind: "image",
  images: [m("fx-em-photo", landscape(1600, 1000, "#2c3646", "#1d2430", "#141a22", "#c9b48a"), 1600, 1000, "https://images.example.net/ridge-panorama.jpg")],
};

const video: Embed = {
  url: "https://files.example.net/mandelbrot-zoom.mp4",
  kind: "video",
  video: m("fx-em-video", clip, 640, 360, "https://files.example.net/mandelbrot-zoom.mp4", { contentType: "video/mp4" }),
};

const summary: Embed = {
  url: "https://notes.example.org/shipping-small-things",
  kind: "link",
  provider: { name: "notes.example.org" },
  title: "Notes on shipping small things",
  description: "Ship the smallest thing that is still whole, then the next one. A year of release notes, and what they taught me about scope.",
  thumbnail: m("fx-em-notes", avatar(400, "#2a3038", "#a3a6ad", "dot"), 400, 400, "https://notes.example.org/avatar.png"),
};

const docs: Embed = {
  url: "https://docs.example.dev/voice/latency",
  kind: "link",
  provider: { name: "Example Docs" },
  title: "Measuring end-to-end voice latency",
  description: "Mouth to ear: capture, processing, encode, network, jitter buffer, decode, playout. How to measure each and where the milliseconds go.",
};

const broken: Embed = {
  url: "https://cdn.gone.example/missing.png",
  kind: "image",
  images: [m("fx-em-broken", "data:image/png;base64,AAAA", 800, 450, "https://cdn.gone.example/missing.png")],
};

/** Embeds by link, for messages whose embeds are fetched per link (DMs, older messages). */
export const LINK_EMBEDS: Record<string, Embed> = {
  [article.url]: article,
  [summary.url]: summary,
};

export const EMBED_MEDIA = media;

let n = 0;
function msg(senderId: string, minutesAgo: number, content: string, embeds?: Embed[], extra: Partial<Message> = {}): Message {
  n += 1;
  return {
    id: `fx-l${String(n).padStart(3, "0")}`,
    channelId: LINKS_CHANNEL_ID,
    senderId,
    content,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    ...(embeds && { embeds }),
    ...extra,
  };
}

export const LINK_MESSAGES: Message[] = [
  msg("fx-tim", 240, `Good write-up on how they did it ${article.url}`, [article]),
  msg("fx-maya", 232, `this is the talk I mentioned ${youtube.url}`, [youtube]),
  msg("fx-jordan", 220, tweet.url, [tweet]),
  msg("fx-sam", 205, `If anyone wants to read the source: ${githubRepo.url}`, [githubRepo]),
  msg("fx-noah", 204, `And the fix that landed this morning ${githubPull.url}`, [githubPull]),
  msg("fx-tim", 180, `someone on here did dovetails too ${reddit.url}`, [reddit]),
  msg("fx-maya", 150, `on repeat today ${spotify.url}`, [spotify]),
  msg("fx-jordan", 130, gif.url, [gif]),
  msg("fx-sam", 110, image.url, [image]),
  msg("fx-noah", 95, video.url, [video]),
  msg("fx-tim", 80, `streaming the jitter buffer work tonight ${twitch.url}`, [twitch]),
  msg("fx-jordan", 64, tweetVideo.url, [tweetVideo]),
  msg("fx-maya", 50, `Two good ones for the latency thread:\n${summary.url}\n${docs.url}`, [summary, docs]),
  msg("fx-jordan", 35, "The status page is <https://status.example.com> if you want to watch it without a preview."),
  msg("fx-sam", 20, broken.url, [broken]),
  msg("fx-noah", 6, `Posted the bridge piece again, without the card: ${article.url}`, [], { suppressEmbeds: true }),
];
