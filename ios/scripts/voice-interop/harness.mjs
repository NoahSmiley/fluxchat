// The voice interop test's harness (ios/scripts/voicetest.sh). It makes the people of the test on a
// private flux-server (test sign-ups) and a voice channel, bundles the desktop-side peers
// (peer.ts: the desktop's own call encryption and the LiveKit JS client) and runs them in
// headless Chrome with its sound muted. It is the meeting point of the three sides:
//
//   GET  /setup     the people (tokens, ids) and the room, for the page and the UI test
//   POST /command   {peer, action: join|leave|mute|unmute, channelId?}: the page does it; answers
//                   once done. lock, accept (a knock, {userId}) and moderate ({userId, muted,
//                   deafened}: a moderator's mute) the harness does itself, as that peer
//   POST /report    the page's peers, four times a second
//   POST /phone     the app's probe (CallProbe.swift), twice a second
//   GET  /state     {setup, peers, phone}: what each side last said
//   POST /quit      stops Chrome and the harness
//
// It also plays a server that turns on the call, with LiveKit's own admin API and keys (as the
// homelab's server holds them): `inject` subscribes the phone to mallory's microphone, which
// LiveKit marks unencrypted, and to the ghost's, a hidden publisher the phone's SDK can't map to
// anyone. Neither may ever reach the phone's speaker. `remove` takes someone out of LiveKit's room
// as flux-server does when they leave (crates/server/src/voice_access.rs).
//
// It runs LiveKit itself (FLUX_LIVEKIT_CONFIG: LiveKit reads LIVEKIT_CONFIG as a config's body), so `restart-livekit` can restart it in the middle of a
// call: everyone reconnects in full, with whatever token their SDK holds by then.
//
// The phone reaches flux-server only through a server that lies on command (liar.mjs, LIAR_PORT,
// `setup.phoneServer`): `lie` {withholdExecute, churnMs, hide, tokenAs, down, drop} sets what it
// tells the phone. Other commands, for the page: `steal` (finn keeps dana's frame key of the epoch
// he is in), `forge` (a LiveKit participant under dana's identity sends under that key), and
// `sendClear` {mode: clear|sif|silence|magic|off} (dana's track goes on marked encrypted, its
// frames in clear: bare, with LiveKit's server-injected-frame trailer, as LiveKit's own Opus
// silence frame with that trailer, or with its "magic bytes").
//
// FLUX_VOICE_PHASE (default, fast) is in /setup, for the UI test to know which server it has.
//
//   node harness.mjs   (FLUX_SERVER, HARNESS_PORT, FLUX_NODE_MODULES, FLUX_CHROME, OUT from the env)
import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startLiar } from "./liar.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const server = process.env.FLUX_SERVER ?? "http://127.0.0.1:5270";
const port = Number(process.env.HARNESS_PORT ?? 5272);
const livekitHttp = process.env.LIVEKIT_HTTP ?? "http://127.0.0.1:7895";
const livekitConfig = process.env.FLUX_LIVEKIT_CONFIG;
const phase = process.env.FLUX_VOICE_PHASE ?? "default";
const liarPort = Number(process.env.LIAR_PORT ?? 5273);
const livekitKey = process.env.LIVEKIT_API_KEY ?? "fluxdevkey";
const livekitSecret = process.env.LIVEKIT_API_SECRET ?? "fluxdevsecret_that_is_at_least_32chars_long";

/** A LiveKit access token signed with the server's own key (HS256), for whatever `claims` say. */
function livekitToken(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "HS256", typ: "JWT" })}.${part({ iss: livekitKey, nbf: now - 10, exp: now + 3600, ...claims })}`;
  return `${body}.${createHmac("sha256", livekitSecret).update(body).digest("base64url")}`;
}

/** LiveKit's RoomService (Twirp, JSON), as an admin of `room`. */
async function roomService(method, room, body) {
  const answer = await fetch(`${livekitHttp}/twirp/livekit.RoomService/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${livekitToken({ video: { roomAdmin: true, room } })}` },
    body: JSON.stringify(body),
  });
  const text = await answer.text();
  if (!answer.ok) throw new Error(`RoomService ${method}: ${answer.status} ${text}`);
  return JSON.parse(text || "{}");
}

/** Subscribes `identity` to every track `publishers` publish in `room`, whatever its client chose. */
async function forceSubscribe(room, identity, publishers) {
  const { participants = [] } = await roomService("ListParticipants", room, { room });
  const sids = participants
    .filter((p) => publishers.includes(p.identity))
    .flatMap((p) => (p.tracks ?? []).map((t) => t.sid));
  if (sids.length < publishers.length) throw new Error(`tracks to inject: found ${sids.length} for ${publishers.join(", ")}`);
  await roomService("UpdateSubscriptions", room, { room, identity, trackSids: sids, subscribe: true });
  return sids;
}
const nodeModules = process.env.FLUX_NODE_MODULES ?? join(repo, "node_modules");
const chrome = process.env.FLUX_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const out = process.env.OUT ?? mkdtempSync(join(tmpdir(), "flux-voice-"));
const site = join(out, "site");
mkdirSync(site, { recursive: true });

function log(...parts) {
  console.log(new Date().toISOString().slice(11, 23), ...parts);
}

async function api(method, path, token, body) {
  const answer = await fetch(server + path, {
    method,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// The people: dana is the desktop (the first sign-up owns the community), finn a second desktop
// member, eve in the LiveKit room with keys of her own, mallory in it with no encryption at all.
// The phone is the app.
async function makePeople() {
  const people = {};
  for (const name of ["dana", "finn", "eve", "mallory", "spy", "phone"]) {
    const signedIn = await api("POST", "/api/auth/test-signup", null, { email: `${name}@flux.local`, username: name });
    people[name] = { name, token: signedIn.token, userId: signedIn.user.id };
  }
  const [community] = await api("GET", "/api/servers", people.dana.token);
  const lounge = await api("POST", `/api/servers/${community.id}/channels`, people.dana.token, { name: "lounge", type: "voice" });
  // Something said in general, so Home lists it (the test opens it in a call).
  const channels = await api("GET", `/api/servers/${community.id}/channels`, people.dana.token);
  const general = channels.find((c) => c.name === "general");
  await api("POST", `/api/channels/${general.id}/messages`, people.dana.token, { content: "Who's around for a call?" });
  return { people, community, room: { id: lounge.id, name: lounge.name } };
}

async function bundle() {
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
  // wasm-bindgen's init() fetches the WASM beside the module that asks for it.
  copyFileSync(join(repo, "src/lib/e2ee/pkg/flux_e2ee_bg.wasm"), join(site, "flux_e2ee_bg.wasm"));
  // LiveKit's worker, with one way in for the test: `fluxClear` has a sender's frames go out in
  // clear (and with a trailer, if given) while its track stays marked encrypted.
  const worker = readFileSync(join(nodeModules, "livekit-client/dist/livekit-client.e2ee.worker.mjs"), "utf8");
  const encode = "  encodeFunction(encodedFrame, controller) {\n    return __awaiter(this, void 0, void 0, function* () {\n";
  if (worker.split(encode).length !== 2) throw new Error("livekit-client's worker changed: the test's hook doesn't fit");
  const hooked = worker.replace(encode, `${encode}      if (self.fluxClear) return fluxClearFrame(encodedFrame, controller);\n`) + `
self.fluxClear = null;
addEventListener("message", (event) => {
  if (event.data?.kind === "fluxClear") self.fluxClear = event.data.data;
});
// LiveKit's own Opus silence frame, a payload libwebrtc lets skip decryption with the trailer.
const fluxSilence = new Uint8Array(80);
fluxSilence.set([0xf8, 0xff, 0xfe]);
function fluxClearFrame(encodedFrame, controller) {
  const trailer = new Uint8Array(self.fluxClear.trailer ?? []);
  const data = self.fluxClear.silence ? fluxSilence : new Uint8Array(encodedFrame.data);
  const out = new Uint8Array(data.length + trailer.length);
  out.set(data);
  out.set(trailer, data.length);
  encodedFrame.data = out.buffer;
  controller.enqueue(encodedFrame);
}
`;
  writeFileSync(join(site, "e2ee-worker.js"), hooked);
  writeFileSync(join(site, "peer.html"), `<!doctype html><meta charset="utf-8"><title>peers</title><script type="module" src="/peer.js"></script>`);
}

// LiveKit, the harness's own child, logging to OUT/livekit.log; its PID in OUT/livekit.pid, so
// voicetest.sh can stop it too.
let livekit = null;
async function startLivekit() {
  if (!livekitConfig) return;
  const logs = openSync(join(out, "livekit.log"), "a");
  livekit = spawn("livekit-server", ["--config", livekitConfig, "--bind", "127.0.0.1"], { stdio: ["ignore", logs, logs] });
  writeFileSync(join(out, "livekit.pid"), String(livekit.pid));
  for (let i = 0; i < 100; i++) {
    if (await fetch(livekitHttp).then((r) => r.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("LiveKit didn't start");
}

async function stopLivekit() {
  const child = livekit;
  livekit = null;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  // LiveKit drains on a TERM, waiting for its rooms to empty: 3 seconds, then it goes.
  const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
  await exited;
  clearTimeout(timer);
}

await startLivekit();
const { people, community, room } = await makePeople();
const ghostIdentity = `ghost-${randomBytes(4).toString("hex")}`;
await bundle();
/** A LiveKit token for the room under `identity`, as a server could mint one. */
const tokenAs = (identity) =>
  livekitToken({ sub: identity, name: identity, video: { roomJoin: true, room: room.id, canPublish: true, canSubscribe: true, canUpdateOwnMetadata: true } });
const liar = startLiar({ port: liarPort, upstream: server, log, tokenFor: tokenAs });
const setup = {
  phase,
  server,
  phoneServer: `http://127.0.0.1:${liarPort}`,
  community: community.id,
  room,
  people: Object.fromEntries(Object.entries(people).map(([name, p]) => [name, { userId: p.userId }])),
  phoneToken: people.phone.token,
  peers: [
    { ...people.dana, mode: "member", tone: 440 },
    { ...people.finn, mode: "member", tone: 880 },
    { ...people.eve, mode: "wrongKey" },
    // Cleartext, at a tone of its own the phone must never play.
    { ...people.mallory, mode: "clear", tone: 550 },
    // Not a member at all: a publisher the server hides from everyone (so no client can map its
    // stream to a participant), sending in clear.
    {
      name: "ghost", userId: ghostIdentity, mode: "clear", tone: 770,
      livekitUrl: livekitHttp.replace(/^http/, "ws"),
      livekit: livekitToken({ sub: ghostIdentity, name: "ghost", video: { roomJoin: true, room: room.id, hidden: true, canPublish: true, canSubscribe: false } }),
    },
    // A member the liar hides from the phone's occupant lists: a listener the server added.
    { ...people.spy, mode: "member" },
    // In LiveKit under dana's identity (the server's token), sending under a key finn kept of an
    // epoch he was in, after he left.
    {
      name: "forger", token: people.finn.token, userId: people.dana.userId, mode: "forge", tone: 990,
      livekitUrl: livekitHttp.replace(/^http/, "ws"),
      livekit: livekitToken({ sub: people.dana.userId, name: "dana", video: { roomJoin: true, room: room.id, canPublish: true, canSubscribe: false } }),
    },
  ],
};

const state = { peers: {}, phone: null, phoneAt: 0, peersAt: 0 };
const commands = [];
const waitingForCommand = [];
const pending = new Map();
let nextId = 1;

function hand(command) {
  const waiter = waitingForCommand.shift();
  if (waiter) waiter(command);
  else commands.push(command);
}

function read(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
}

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
    if (url.pathname === "/state") return json({ setup, ...state, liar: liar.said, now: Date.now() });
    if (url.pathname === "/command" && req.method === "GET") {
      const command = commands.shift() ?? (await new Promise((resolve) => waitingForCommand.push(resolve)));
      return json(command);
    }
    if (url.pathname === "/command" && req.method === "POST") {
      const command = { ...JSON.parse(await read(req)), id: nextId++ };
      log("command", JSON.stringify(command));
      // The room rules, over REST as the desktop's owner would: lock the room, let a knock in.
      const who = people[command.peer];
      if (command.action === "lock" && who) {
        await api("PATCH", `/api/servers/${community.id}/channels/${command.channelId}`, who.token, { isLocked: true });
        return json({ error: null });
      }
      if (command.action === "inject") {
        const sids = await forceSubscribe(room.id, people.phone.userId, [people.mallory.userId, ghostIdentity]);
        log("injected", sids.join(", "));
        return json({ error: null });
      }
      if (command.action === "remove") {
        await roomService("RemoveParticipant", room.id, { room: room.id, identity: command.userId });
        log("removed", command.userId);
        return json({ error: null });
      }
      if (command.action === "lie") {
        liar.set(command.lies ?? {});
        return json({ error: null });
      }
      if (command.action === "restart-livekit") {
        await stopLivekit();
        await startLivekit();
        log("LiveKit restarted");
        return json({ error: null });
      }
      // A moderator's mute (and deafen) of someone, as the desktop's owner sets it on their card.
      if (command.action === "moderate" && who) {
        await api("PUT", `/api/servers/${community.id}/members/${command.userId}/voice`, who.token,
          { muted: !!command.muted, deafened: !!command.deafened });
        return json({ error: null });
      }
      if (command.action === "accept" && who) {
        await api("POST", `/api/servers/${community.id}/rooms/${command.channelId}/accept-knock`, who.token, { userId: command.userId });
        return json({ error: null });
      }
      const done = new Promise((resolve) => {
        pending.set(command.id, resolve);
        setTimeout(() => resolve({ error: "the page didn't answer in 30 s" }), 30_000);
      });
      hand(command);
      const result = await done;
      log("done", command.id, JSON.stringify(result));
      return json(result, result.error ? 500 : 200);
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
  liar.close();
  if (browser) browser.kill("SIGTERM");
  http.close();
  void stopLivekit().finally(() => setTimeout(() => process.exit(0), 300));
}
process.on("SIGTERM", quit);
process.on("SIGINT", quit);

http.listen(port, "127.0.0.1", () => {
  log(`harness on http://127.0.0.1:${port}, room ${room.id}`);
  // Its own profile, deleted after; no sound reaches the speakers (--mute-audio).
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
