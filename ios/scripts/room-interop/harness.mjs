// The room interop test's harness (ios/scripts/roomtest.sh): a call's streams, music and soundboard
// between the phone and the desktop's side. It makes the people of the test on a private flux-server
// (test sign-ups), a voice channel and a sound, makes the test's music (tones, with ffmpeg) and
// serves it as Jellyfin does, with a yt-dlp of its own for YouTube, bundles the desktop-side peers
// (peer.ts: the desktop's own call encryption and the LiveKit JS client) and runs them in headless
// Chrome with its sound muted. It is the meeting point of the sides:
//
//   GET  /setup     the people, the room, the tracks and the sound, for the page and the UI test
//   POST /command   {peer, action: join|share|unshare|sound|leave, ...}: the page does it;
//                   inject the harness does itself, through LiveKit's admin API
//   POST /as        {peer, method, path, body}: REST as that person (dana's music controls)
//   POST /report    the page's peers, four times a second
//   POST /phone     the app's room probe (RoomProbe.swift), twice a second
//   POST /voice     the app's call probe (CallProbe.swift): the call's keys and members
//   GET  /state     {setup, peers, phone}: what each side last said
//   POST /snap      {udid, name}: a picture of the simulator's screen, into OUT/shots
//   POST /quit      stops Chrome and the harness
//
//   node harness.mjs   (FLUX_SERVER, HARNESS_PORT, JELLYFIN_PORT, LIVEKIT_URL, LIVEKIT_KEY,
//                       LIVEKIT_SECRET, FLUX_NODE_MODULES, FLUX_CHROME, OUT from the env)
//   node harness.mjs assets   only makes the music, the fake yt-dlp and Jellyfin's answers (OUT)
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const server = process.env.FLUX_SERVER ?? "http://127.0.0.1:5280";
const port = Number(process.env.HARNESS_PORT ?? 5282);
const jellyfinPort = Number(process.env.JELLYFIN_PORT ?? 5283);
const livekitUrl = process.env.LIVEKIT_URL ?? "ws://127.0.0.1:7905";
const livekitKey = process.env.LIVEKIT_KEY ?? "fluxdevkey";
const livekitSecret = process.env.LIVEKIT_SECRET ?? "fluxdevsecret_that_is_at_least_32chars_long";
const nodeModules = process.env.FLUX_NODE_MODULES ?? join(repo, "node_modules");
const chrome = process.env.FLUX_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const out = process.env.OUT ?? join(tmpdir(), `flux-room-${process.pid}`);
const site = join(out, "site");
const media = join(out, "media");
const JELLYFIN_TOKEN = "room-test-jellyfin-token";

function log(...parts) {
  console.log(new Date().toISOString().slice(11, 23), ...parts);
}

// MARK: The music

/** The library: three tracks, each a tone of its own, so the phone's tap tells them apart. */
const TRACKS = [
  { id: "trk-a", title: "Harbor Lights", artist: "Test Band", album: "Tones", tone: 330, seconds: 60 },
  { id: "trk-b", title: "Second Tone", artist: "Test Band", album: "Tones", tone: 392, seconds: 60 },
  { id: "trk-c", title: "Third Tone", artist: "Other Band", album: "More Tones", tone: 523, seconds: 45 },
];
/** YouTube: one as AAC in MP4 (which the phone plays) and one as Opus in WebM (which it can't). */
const VIDEOS = [
  { id: "phonesongm4", title: "Test Band - Phone Song", channel: "Test Band", ext: "m4a", tone: 659, seconds: 40 },
  { id: "websongwebm", title: "Test Band - Web Song", channel: "Test Band", ext: "webm", tone: 659, seconds: 40 },
];

function ffmpeg(args) {
  const run = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
  if (run.status !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${run.stderr}`);
}

function makeAssets() {
  mkdirSync(media, { recursive: true });
  for (const t of TRACKS) {
    const file = join(media, `${t.id}.flac`);
    if (!existsSync(file)) ffmpeg(["-f", "lavfi", "-i", `sine=frequency=${t.tone}:duration=${t.seconds}:sample_rate=44100`, "-ac", "2", "-sample_fmt", "s16", "-c:a", "flac", file]);
    const cover = join(media, `${t.id}.png`);
    const colour = { 330: "0x2e6f8e", 392: "0x8e5a2e", 523: "0x5a2e8e" }[t.tone];
    if (!existsSync(cover)) ffmpeg(["-f", "lavfi", "-i", `color=c=${colour}:s=320x320`, "-frames:v", "1", cover]);
  }
  for (const v of VIDEOS) {
    const file = join(media, `${v.id}.${v.ext}`);
    const codec = v.ext === "webm" ? ["-c:a", "libopus", "-b:a", "128k"] : ["-c:a", "aac", "-b:a", "160k"];
    if (!existsSync(file)) ffmpeg(["-f", "lavfi", "-i", `sine=frequency=${v.tone}:duration=${v.seconds}:sample_rate=48000`, "-ac", "2", ...codec, file]);
  }
  const clip = join(media, "airhorn.mp3");
  if (!existsSync(clip)) ffmpeg(["-f", "lavfi", "-i", "sine=frequency=880:duration=0.6", "-c:a", "libmp3lame", "-b:a", "128k", clip]);
  // yt-dlp's stand-in: the search lines, a video's own line, and a download that writes the info
  // file and then the audio, as the server reads them (crates/server/src/music/youtube.rs).
  const lines = VIDEOS.map((v) => JSON.stringify({ id: v.id, title: v.title, channel: v.channel, duration: v.seconds })).join("\n") + "\n";
  writeFileSync(join(out, "search.jsonl"), lines);
  const sizes = Object.fromEntries(VIDEOS.map((v) => [v.id, statSync(join(media, `${v.id}.${v.ext}`)).size]));
  const exts = Object.fromEntries(VIDEOS.map((v) => [v.id, v.ext]));
  const script = `#!/bin/sh
here="${out}"
mode=""; info=""; target=""; prev=""; rest=""; dest=""
for arg in "$@"; do
  if [ -n "$rest" ]; then target="$arg"; continue; fi
  case "$arg" in
    --) rest=1 ;;
    --version) echo "2026.12.06"; exit 0 ;;
    -U) echo "Latest version: 2026.12.06"; exit 0 ;;
    --flat-playlist) mode=search ;;
    --skip-download) mode=video ;;
    --write-info-json) mode=download ;;
  esac
  if [ "$prev" = "-o" ]; then
    case "$arg" in infojson:*) info="\${arg#infojson:}" ;; *) dest="$arg" ;; esac
  fi
  prev="$arg"
done
id="\${target##*v=}"
case "$mode" in
  search) if [ "\${target#*youtube.com}" != "$target" ]; then grep "\\"$id\\"" "$here/search.jsonl"; else cat "$here/search.jsonl"; fi ;;
  video) grep "\\"$id\\"" "$here/search.jsonl" ;;
  download)
    case "$id" in
${VIDEOS.map((v) => `      ${v.id}) ext=${exts[v.id]}; size=${sizes[v.id]} ;;`).join("\n")}
      *) echo "ERROR: [youtube] $id: Video unavailable" >&2; exit 1 ;;
    esac
    echo "{\\"id\\": \\"$id\\", \\"ext\\": \\"$ext\\", \\"filesize\\": $size, \\"duration\\": 40}" > "$info.info.json"
    sleep 0.3
    cp "$here/media/$id.$ext" "\${dest%.%(ext)s}.$ext"
    ;;
esac
`;
  writeFileSync(join(out, "yt-dlp"), script);
  chmodSync(join(out, "yt-dlp"), 0o755);
}

/** Jellyfin's answers for the library (as crates/server/tests/music_test.rs fakes it). */
function jellyfinItem(t) {
  return {
    Id: t.id, Name: t.title, Artists: [t.artist], AlbumArtist: t.artist, Album: t.album, AlbumId: `album-${t.id}`,
    AlbumPrimaryImageTag: "tag", RunTimeTicks: t.seconds * 10_000_000, NormalizationGain: -3, Container: "flac",
    MediaStreams: [{ Type: "Audio", Codec: "flac", BitDepth: 16, SampleRate: 44100, Channels: 2 }],
  };
}

function serveJellyfin() {
  const jellyfin = createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${jellyfinPort}`);
    if (req.headers["x-emby-token"] !== JELLYFIN_TOKEN) {
      res.writeHead(401);
      return res.end();
    }
    const json = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/Users/Me") return json({ Id: "flux-user", Name: "flux", Policy: { IsAdministrator: false } });
    if (url.pathname === "/Users/flux-user/Items") {
      if (url.searchParams.get("IncludeItemTypes") === "MusicAlbum") {
        return json({ Items: TRACKS.map((t) => ({ Id: `album-${t.id}`, Name: t.album })), TotalRecordCount: TRACKS.length, StartIndex: 0 });
      }
      const start = Number(url.searchParams.get("StartIndex") ?? 0);
      const items = TRACKS.map(jellyfinItem).slice(start);
      return json({ Items: items, TotalRecordCount: TRACKS.length, StartIndex: start });
    }
    const item = url.pathname.match(/^\/Users\/flux-user\/Items\/([^/]+)$/);
    if (item) {
      const t = TRACKS.find((x) => x.id === item[1]);
      if (!t) {
        res.writeHead(404);
        return res.end();
      }
      const size = statSync(join(media, `${t.id}.flac`)).size;
      return json({ ...jellyfinItem(t), MediaSources: [{ Id: t.id, Container: "flac", Size: size, Bitrate: Math.round((size * 8) / t.seconds), MediaStreams: jellyfinItem(t).MediaStreams }] });
    }
    const audio = url.pathname.match(/^\/Audio\/([^/]+)\/stream$/);
    if (audio) {
      const file = join(media, `${audio[1]}.flac`);
      if (!existsSync(file)) {
        res.writeHead(404);
        return res.end();
      }
      const bytes = readFileSync(file);
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
      if (!range) {
        res.writeHead(200, { "content-type": "audio/flac", "accept-ranges": "bytes", "content-length": bytes.length });
        return res.end(bytes);
      }
      const startAt = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      res.writeHead(206, { "content-type": "audio/flac", "accept-ranges": "bytes", "content-range": `bytes ${startAt}-${end}/${bytes.length}`, "content-length": end - startAt + 1 });
      return res.end(bytes.subarray(startAt, end + 1));
    }
    const image = url.pathname.match(/^\/Items\/album-([^/]+)\/Images\/Primary$/);
    if (image && existsSync(join(media, `${image[1]}.png`))) {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(readFileSync(join(media, `${image[1]}.png`)));
    }
    res.writeHead(404);
    res.end();
  });
  jellyfin.listen(jellyfinPort, "127.0.0.1");
  return jellyfin;
}

if (process.argv[2] === "assets") {
  makeAssets();
  serveJellyfin();
  log(`assets in ${out}, Jellyfin on ${jellyfinPort}`);
} else {
  await run();
}

// MARK: The test

/** LiveKit's RoomService (Twirp, JSON), as an admin of `room`: what a hostile server can do. */
async function roomService(method, room, body) {
  const answer = await fetch(`${livekitUrl.replace(/^ws/, "http")}/twirp/livekit.RoomService/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${adminToken(room)}` },
    body: JSON.stringify(body),
  });
  const text = await answer.text();
  if (!answer.ok) throw new Error(`RoomService ${method}: ${answer.status} ${text}`);
  return JSON.parse(text || "{}");
}

/** Subscribes `identity` to every track `publishers` publish in `room`, whatever its client chose. */
async function forceSubscribe(room, identity, publishers) {
  const { participants = [] } = await roomService("ListParticipants", room, { room });
  const sids = participants.filter((p) => publishers.includes(p.identity)).flatMap((p) => (p.tracks ?? []).map((t) => t.sid));
  if (sids.length === 0) throw new Error(`no tracks to inject for ${publishers.join(", ")}`);
  await roomService("UpdateSubscriptions", room, { room, identity, trackSids: sids, subscribe: true });
  return sids;
}

async function api(method, path, token, body) {
  const answer = await fetch(server + path, {
    method,
    headers: { ...(body !== undefined && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

function adminToken(room) {
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ iss: livekitKey, nbf: now - 10, exp: now + 3600, video: { roomAdmin: true, room } })}`;
  return `${head}.${createHmac("sha256", livekitSecret).update(head).digest("base64url")}`;
}

/** A LiveKit token as the server's key signs one: what a server that wanted to could hand anyone. */
function livekitToken(identity, room, { publish = true } = {}) {
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: livekitKey, sub: identity, nbf: now - 10, exp: now + 6 * 3600, name: identity,
    video: { room, roomJoin: true, canPublish: publish, canSubscribe: false, canPublishSources: ["screen_share", "screen_share_audio"] },
  };
  const head = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}`;
  return `${head}.${createHmac("sha256", livekitSecret).update(head).digest("base64url")}`;
}

// dana is the desktop (the first sign-up owns the community) and streams as its native stream
// does; finn is in the call with a screen share keyed wrong, eve with one in clear; mallory isn't
// in the call and shares in clear; the server injects two more. The phone is the app.
async function makePeople() {
  const people = {};
  for (const name of ["dana", "finn", "eve", "mallory", "phone"]) {
    const signedIn = await api("POST", "/api/auth/test-signup", null, { email: `${name}@flux.local`, username: name });
    people[name] = { name, token: signedIn.token, userId: signedIn.user.id };
  }
  const [community] = await api("GET", "/api/servers", people.dana.token);
  const lounge = await api("POST", `/api/servers/${community.id}/channels`, people.dana.token, { name: "lounge", type: "voice" });
  const channels = await api("GET", `/api/servers/${community.id}/channels`, people.dana.token);
  const general = channels.find((c) => c.name === "general");
  await api("POST", `/api/channels/${general.id}/messages`, people.dana.token, { content: "Stream's up in lounge" });
  // A sound on the soundboard, as an admin adds one.
  const form = new FormData();
  form.append("file", new Blob([readFileSync(join(media, "airhorn.mp3"))], { type: "audio/mpeg" }), "airhorn.mp3");
  const upload = await fetch(`${server}/api/upload`, { method: "POST", headers: { authorization: `Bearer ${people.dana.token}` }, body: form });
  if (!upload.ok) throw new Error(`upload: ${upload.status} ${await upload.text()}`);
  const clip = await upload.json();
  const sound = await api("POST", `/api/servers/${community.id}/soundboard`, people.dana.token, {
    name: "Airhorn", emoji: "\u{1F4EF}", audioAttachmentId: clip.id, volume: 0.8,
  });
  return { people, community, room: { id: lounge.id, name: lounge.name }, sound: { id: sound.id, name: sound.name } };
}

async function bundle() {
  mkdirSync(site, { recursive: true });
  const require = createRequire(join(nodeModules, "noop.js"));
  const esbuild = require("esbuild");
  await esbuild.build({
    entryPoints: [join(here, "peer.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    outfile: join(site, "peer.js"),
    alias: { "@": join(repo, "src") },
    nodePaths: [nodeModules],
    logLevel: "warning",
  });
  copyFileSync(join(repo, "src/lib/e2ee/pkg/flux_e2ee_bg.wasm"), join(site, "flux_e2ee_bg.wasm"));
  copyFileSync(join(nodeModules, "livekit-client/dist/livekit-client.e2ee.worker.mjs"), join(site, "e2ee-worker.js"));
  writeFileSync(join(site, "peer.html"), `<!doctype html><meta charset="utf-8"><title>peers</title><script type="module" src="/peer.js"></script>`);
}

async function run() {
  makeAssets();
  serveJellyfin();
  // flux-server reads the library at its start: roomtest.sh starts it once Jellyfin answers here.
  writeFileSync(join(out, "jellyfin.ready"), "");
  for (let i = 0; i < 100 && !(await fetch(`${server}/api/auth/get-session`).then((r) => r.ok, () => false)); i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const { people, community, room, sound } = await makePeople();
  await bundle();
  const screenRoom = `${room.id}:screen`;
  const setup = {
    server,
    community: community.id,
    room,
    sound,
    tracks: TRACKS.map(({ id, title, artist, tone }) => ({ id, title, artist, tone })),
    videos: VIDEOS.map(({ id, title, ext, tone }) => ({ id, title, ext, tone })),
    people: Object.fromEntries(Object.entries(people).map(([name, p]) => [name, { userId: p.userId }])),
    phoneToken: people.phone.token,
    peers: [
      { ...people.dana, member: true },
      { ...people.finn, member: true },
      { ...people.eve, member: true },
      { ...people.mallory, member: false },
      // Injected by "the server": an identity that is nobody in the call, encrypted with keys of
      // its own, and one sending in clear.
      { name: "ghost", token: "", userId: "ghost", member: false,
        livekit: { url: livekitUrl, token: livekitToken("ghost-stream", screenRoom), identity: "ghost-stream", encrypted: true } },
      { name: "phantom", token: "", userId: "phantom", member: false,
        livekit: { url: livekitUrl, token: livekitToken("phantom", screenRoom), identity: "phantom", encrypted: false } },
    ],
  };

  const state = { peers: {}, phone: null, phoneAt: 0, peersAt: 0, voice: null };
  const commands = [];
  const waiting = [];
  const pending = new Map();
  let nextId = 1;
  const hand = (command) => {
    const waiter = waiting.shift();
    if (waiter) waiter(command);
    else commands.push(command);
  };
  const read = (req) => new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
  const types = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" };

  let browser = null;
  const http = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const json = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.method === "GET" && ["/peer.html", "/peer.js", "/flux_e2ee_bg.wasm", "/e2ee-worker.js"].includes(url.pathname)) {
        const file = url.pathname.slice(1);
        res.writeHead(200, { "content-type": types[file.slice(file.lastIndexOf("."))] });
        return res.end(readFileSync(join(site, file)));
      }
      if (url.pathname === "/setup") return json(setup);
      if (url.pathname === "/state") return json({ setup, ...state, now: Date.now() });
      if (url.pathname === "/command" && req.method === "GET") {
        const command = commands.shift() ?? (await new Promise((resolve) => waiting.push(resolve)));
        return json(command);
      }
      if (url.pathname === "/command" && req.method === "POST") {
        const command = { ...JSON.parse(await read(req)), id: nextId++ };
        log("command", JSON.stringify(command));
        // The server forcing the phone onto every share it shouldn't take: in clear, from outside
        // the call, and from identities that map to nobody.
        if (command.action === "inject") {
          const sids = await forceSubscribe(screenRoom, people.phone.userId, [people.eve.userId, people.mallory.userId, "ghost-stream", "phantom"]);
          log("injected", sids.join(", "));
          return json({ error: null, sids });
        }
        const done = new Promise((resolve) => {
          pending.set(command.id, resolve);
          setTimeout(() => resolve({ error: "the page didn't answer in 40 s" }), 40_000);
        });
        hand(command);
        const result = await done;
        log("done", command.id, JSON.stringify(result));
        return json(result, result.error ? 500 : 200);
      }
      if (url.pathname === "/as" && req.method === "POST") {
        const { peer, method, path, body } = JSON.parse(await read(req));
        const who = people[peer];
        if (!who) return json({ error: `nobody called ${peer}` }, 400);
        try {
          return json({ answer: await api(method, path, who.token, body) });
        } catch (e) {
          return json({ error: String(e) }, 500);
        }
      }
      // The test asks for a picture of the simulator's screen as it really is (an app's own
      // screenshot draws a turned screen sideways): {udid, name} into OUT/shots.
      if (url.pathname === "/snap" && req.method === "POST") {
        const { udid, name } = JSON.parse(await read(req));
        mkdirSync(join(out, "shots"), { recursive: true });
        const shot = spawnSync("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", join(out, "shots", `${name}.png`)], { stdio: "ignore" });
        return json({ ok: shot.status === 0 });
      }
      if (url.pathname === "/done") {
        const { id, error } = JSON.parse(await read(req));
        pending.get(id)?.({ error });
        pending.delete(id);
        return json({});
      }
      if (url.pathname === "/report") {
        state.peers = JSON.parse(await read(req));
        state.peersAt = Date.now();
        return json({});
      }
      // The app's call probe (CallProbe.swift): the call's encryption, which the test reads.
      if (url.pathname === "/voice") {
        state.voice = JSON.parse(await read(req));
        return json({});
      }
      if (url.pathname === "/phone") {
        state.phone = JSON.parse(await read(req));
        state.phoneAt = Date.now();
        return json({});
      }
      if (url.pathname === "/quit") {
        json({});
        return quit();
      }
      json({ error: "not found" }, 404);
    } catch (e) {
      json({ error: String(e) }, 500);
    }
  });

  function quit() {
    writeFileSync(join(out, "final-state.json"), JSON.stringify(state, null, 2));
    if (browser) browser.kill("SIGTERM");
    http.close();
    setTimeout(() => process.exit(0), 300);
  }
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);

  http.listen(port, "127.0.0.1", () => {
    log(`harness on http://127.0.0.1:${port}, room ${room.id}`);
    const profile = join(out, "chrome-profile");
    browser = spawn(chrome, [
      "--headless=new",
      "--mute-audio",
      "--autoplay-policy=no-user-gesture-required",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-extensions",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      `http://127.0.0.1:${port}/peer.html?server=${encodeURIComponent(server)}`,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    browser.stderr.on("data", (chunk) => {
      const text = String(chunk);
      if (/error|exception/i.test(text) && !/GPU|gcm|DEPRECATED_ENDPOINT|Fontconfig/i.test(text)) process.stdout.write(`chrome: ${text}`);
    });
    browser.on("exit", (code) => {
      log("chrome exited", code);
      rmSync(profile, { recursive: true, force: true });
    });
    writeFileSync(join(out, "chrome.pid"), String(browser.pid));
  });
}
