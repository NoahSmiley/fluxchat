// The voice move test (docs/ARCHITECTURE.md, "Voice servers"): a call on two real LiveKits. A
// private flux-server with both, and two people, each the app's own call code (page.ts) in a
// headless Chrome of its own with its sound muted, sending a tone. It checks, by what each LiveKit
// says of its rooms and by what each person hears, that a call goes where its room is set to go,
// that changing that moves everyone in it (still encrypted, still muted if they were), and that a
// LiveKit that is down is passed over. Prints one line a check, then failures=N. Its two parts, `move`
// and `down`, run side by side, each with everything of its own; name one to run only that.
//
//   FLUX_SERVER_BIN=target/debug/flux-server node scripts/voice-move-test/run.mjs
//
// Needs livekit-server on PATH (or LIVEKIT_SERVER) and Chrome (FLUX_CHROME, else the usual place).
// Everything it starts it stops, by PID; its files go in a temporary directory, deleted after (kept
// with KEEP=1).
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { copyFileSync, createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createConnection, createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const part = process.argv[2];
if (!part) {
  const failed = await Promise.all(["move", "down"].map((name) => new Promise((done) => {
    let said = "";
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), name], { stdio: ["ignore", "pipe", "inherit"] });
    child.stdout.on("data", (chunk) => (said += chunk));
    child.once("close", (code) => {
      console.log(`---- ${name}\n${said}`);
      done(code !== 0);
    });
  })));
  process.exit(failed.some(Boolean) ? 1 : 0);
}

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const nodeModules = join(repo, "node_modules");
const esbuild = createRequire(join(nodeModules, "noop.js"))("esbuild");
const exe = process.platform === "win32" ? ".exe" : "";
const serverPath = resolve(process.env.FLUX_SERVER_BIN ?? join(repo, `target/debug/flux-server${exe}`));
const livekitPath = process.env.LIVEKIT_SERVER ?? "livekit-server";
const chromePath = process.env.FLUX_CHROME ?? {
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  win32: "C:/Program Files/Google/Chrome/Application/chrome.exe",
}[process.platform] ?? "google-chrome";
const out = mkdtempSync(join(tmpdir(), "flux-voice-move-"));
const site = join(out, "site");
mkdirSync(site);
mkdirSync(join(out, "uploads"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
function start(name, command, args, env = {}) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const file = createWriteStream(join(out, `${name}.log`), { flags: "a" });
  child.stdout.pipe(file, { end: false });
  child.stderr.pipe(file, { end: false });
  child.on("error", (e) => console.log(`${name}: ${e.message}`));
  children.push(child);
  return child;
}
const running = (child) => child.pid && child.exitCode === null && child.signalCode === null;
async function stop(child) {
  if (!running(child)) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill();
  await Promise.race([gone, sleep(5000)]);
  if (running(child)) child.kill("SIGKILL");
}

async function freePort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}
async function listening(port) {
  for (let i = 0; i < 150; i++) {
    const open = await new Promise((r) => {
      const socket = createConnection({ port, host: "127.0.0.1" }, () => (socket.end(), r(true)));
      socket.on("error", () => r(false));
    });
    if (open) return;
    await sleep(100);
  }
  throw new Error(`nothing listens on ${port}`);
}

// ---- The two LiveKits, each with its own key ----

const udp = (part === "move" ? 52_000 : 54_000) + Math.floor(Math.random() * 20) * 100;
async function livekit(id, n) {
  const [port, tcp] = [await freePort(), await freePort()];
  const lk = { id, port, url: `ws://127.0.0.1:${port}`, key: `key-${id}`, secret: `${id}-secret-that-is-at-least-32-characters-long` };
  const config = join(out, `${id}.yaml`);
  writeFileSync(config, `port: ${port}
bind_addresses: ["127.0.0.1"]
keys: { ${lk.key}: ${lk.secret} }
rtc: { port_range_start: ${udp + n * 50}, port_range_end: ${udp + n * 50 + 49}, tcp_port: ${tcp}, node_ip: 127.0.0.1, use_external_ip: false, enable_loopback_candidate: true }
room: { auto_create: true, departure_timeout: 1 }
logging: { level: ${process.env.LIVEKIT_LOG ?? "warn"} }
`);
  lk.start = async () => {
    lk.child = start(id, livekitPath, ["--config", config]);
    await listening(port);
  };
  await lk.start();
  return lk;
}

/** Who is in the voice room of `channelId` on `lk`, as LiveKit itself says. */
async function inRoom(lk, channelId) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "HS256", typ: "JWT" })}.${part({ iss: lk.key, nbf: now - 5, exp: now + 60, video: { roomAdmin: true, room: channelId } })}`;
  const token = `${body}.${createHmac("sha256", lk.secret).update(body).digest("base64url")}`;
  const answer = await fetch(`http://127.0.0.1:${lk.port}/twirp/livekit.RoomService/ListParticipants`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ room: channelId }),
  });
  if (answer.status === 404) return [];
  return ((await answer.json()).participants ?? []).map((p) => p.identity).sort();
}

// ---- The page: the app's code, with the shell's commands answered by shell.ts ----

async function bundle(hosts, server) {
  const desktop = {
    name: "desktop",
    setup(build) {
      build.onResolve({ filter: /^@tauri-apps\/api\/(core|event)$/ }, () => ({ path: join(here, "shell.ts") }));
      build.onResolve({ filter: /\?raw$/ }, (a) => ({ path: resolve(a.resolveDir, a.path.slice(0, -4)), namespace: "raw" }));
      build.onLoad({ filter: /.*/, namespace: "raw" }, (a) => ({ contents: readFileSync(a.path, "utf8"), loader: "text" }));
      // The addresses this build may connect to are the test's.
      build.onLoad({ filter: /[\\/]src[\\/]lib[\\/]voiceHosts\.ts$/ }, () => ({ contents: `export const VOICE_HOSTS = ${JSON.stringify(hosts)};`, loader: "ts" }));
    },
  };
  await esbuild.build({
    entryPoints: [join(here, "page.ts")], bundle: true, format: "esm", target: "es2022", outfile: join(site, "page.js"),
    alias: { "@": join(repo, "src") }, nodePaths: [nodeModules], plugins: [desktop], logLevel: "error",
    loader: { ".svg": "dataurl", ".png": "dataurl", ".css": "empty", ".mp3": "dataurl", ".wav": "dataurl", ".ogg": "dataurl" },
    define: {
      "import.meta.env.VITE_SERVER_URL": JSON.stringify(server), "import.meta.env.VITE_API_PORT": '""',
      "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env.BASE_URL": '"/"',
    },
  });
  copyFileSync(join(repo, "src/lib/e2ee/pkg/flux_e2ee_bg.wasm"), join(site, "flux_e2ee_bg.wasm"));
  const patch = join(out, "worker-patch.mjs");
  await esbuild.build({ entryPoints: [join(repo, "src/lib/e2ee/worker-patch.ts")], bundle: true, format: "esm", platform: "node", outfile: patch, logLevel: "error" });
  const { patchE2eeWorker } = await import(pathToFileURL(patch).href);
  const { version } = JSON.parse(readFileSync(join(nodeModules, "livekit-client/package.json"), "utf8"));
  writeFileSync(join(site, "worker.js"), patchE2eeWorker(readFileSync(join(nodeModules, "livekit-client/dist/livekit-client.e2ee.worker.mjs"), "utf8"), version));
}

const FILES = {
  "/": [null, "text/html"], "/page.js": ["page.js", "text/javascript"], "/flux_e2ee_bg.wasm": ["flux_e2ee_bg.wasm", "application/wasm"],
  "/livekit-client/e2ee-worker": ["worker.js", "text/javascript"],
};

/** A person's app: its page at an address of its own (so its own storage), in a Chrome of its own. */
class Person {
  constructor(name, tone, port) {
    Object.assign(this, { name, tone, port, next: 1, waiting: new Map(), queue: [], ask: null, reports: [] });
  }

  async open(token, userId) {
    Object.assign(this, { token, userId });
    const page = `<!doctype html><meta charset="utf-8"><title>${this.name}</title><script>localStorage.setItem("flux-session-token", ${JSON.stringify(token)})</script><script type="module" src="/page.js"></script>`;
    this.http = createHttp(async (req, res) => {
      const { pathname } = new URL(req.url, "http://x");
      const file = FILES[pathname];
      if (req.method === "GET" && file) {
        res.writeHead(200, { "content-type": file[1] });
        return res.end(file[0] ? readFileSync(join(site, file[0])) : page);
      }
      if (pathname === "/command") {
        const command = this.queue.shift() ?? (await new Promise((r) => (this.ask = r)));
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(command));
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      res.end();
      if (pathname === "/report") this.reports.push(JSON.parse(body));
      if (pathname === "/log") console.log(`${this.name}:`, body);
      if (pathname === "/done") {
        const { id, error } = JSON.parse(body);
        this.waiting.get(id)?.(error);
      }
    });
    await new Promise((r) => this.http.listen(this.port, "127.0.0.1", r));
    start(`chrome-${this.name}`, chromePath, [
      "--headless=new", "--mute-audio", "--no-first-run", "--no-default-browser-check", "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--enable-logging=stderr", "--remote-debugging-port=0",
      // Everything is on 127.0.0.1, which Chrome otherwise leaves out of WebRTC (Windows won't send there from another address).
      "--allow-loopback-in-peer-connection", "--disable-features=WebRtcHideLocalIpsWithMdns",
      `--user-data-dir=${join(out, `profile-${this.name}`)}`, `http://127.0.0.1:${this.port}/?tone=${this.tone}`,
    ]);
    await until(`${this.name}'s app is up`, () => this.now, 30_000);
  }

  get now() {
    return this.reports.at(-1);
  }

  async do(action, channelId) {
    const command = { id: this.next++, action, channelId };
    const done = new Promise((r) => this.waiting.set(command.id, r));
    if (this.ask) {
      this.ask(command);
      this.ask = null;
    } else this.queue.push(command);
    const error = await Promise.race([done, sleep(40_000).then(() => "no answer in 40 s")]);
    if (error) throw new Error(`${this.name} ${action}: ${error}`);
  }

  hears(other, since = 0) {
    return this.reports.some((r) => r.at > since && r.engine.heard[other.userId] === other.tone);
  }
}

// ---- Checks ----

let failures = 0;
function ok(passed, what, detail) {
  console.log(`${passed ? "ok  " : "FAIL"} ${what}${!passed && detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
  if (!passed) failures++;
}
async function until(what, test, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await sleep(100);
  }
}
/** `until`, as a check. */
async function reaches(what, test, detail, ms) {
  const reached = await until(what, test, ms).catch(() => null);
  ok(!!reached, what, detail?.());
  return !!reached;
}

const people = [];
async function main() {
  const [home, away] = await Promise.all([livekit("home", 0), livekit("away", 1)]);
  const [port, annPort, bobPort] = [await freePort(), await freePort(), await freePort()];
  const base = `http://127.0.0.1:${port}`;
  await bundle([home.url, away.url], base);
  start("server", serverPath, [], {
    HOST: "127.0.0.1", PORT: String(port), PUBLIC_URL: base, DATABASE_PATH: join(out, "flux.db"), UPLOAD_DIR: join(out, "uploads"),
    BETTER_AUTH_SECRET: "test-voice-move", CORS_ORIGINS: `http://127.0.0.1:${annPort},http://127.0.0.1:${bobPort}`,
    LIVEKIT_ID: "home", LIVEKIT_NAME: "Home", LIVEKIT_URL: home.url, LIVEKIT_API_URL: "", LIVEKIT_API_KEY: home.key, LIVEKIT_API_SECRET: home.secret,
    VOICE_SERVERS: JSON.stringify([{ id: "away", name: "Away", url: away.url, apiKey: away.key, apiSecret: away.secret }]),
    JELLYFIN_URL: "", JELLYFIN_TOKEN: "", YT_DLP: "no-yt-dlp-here", RUST_LOG: "info",
  });
  await listening(port);
  const api = async (method, path, body, token) => {
    const res = await fetch(`${base}/api${path}`, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  };

  const ann = new Person("ann", 440, annPort);
  const bob = new Person("bob", 660, bobPort);
  people.push(ann, bob);
  const signedIn = [];
  for (const p of people) signedIn.push(await api("POST", "/auth/test-signup", { email: `${p.name}@flux.local`, username: p.name }));
  const owner = signedIn[0].token;
  const [community] = await api("GET", "/servers", undefined, owner);
  const channel = (name) => api("POST", `/servers/${community.id}/channels`, { name, type: "voice" }, owner);
  const [lounge, den, attic, loft] = [await channel("lounge"), await channel("den"), await channel("attic"), await channel("loft")];
  const send = (channelId, voiceServer) => api("PATCH", `/servers/${community.id}/channels/${channelId}`, { voiceServer }, owner);
  await Promise.all(people.map((p, i) => p.open(signedIn[i].token, signedIn[i].user.id)));
  const both = people.map((p) => p.userId).sort().join();

  /** Both on `lk` and nobody on `other`, in an encrypted call, hearing each other since `since`. */
  async function together(what, lk, other, room, since) {
    const at = [];
    await reaches(`${what}: both are on ${lk.id}`, async () => (await inRoom(lk, room.id)).join() === both, undefined, 20_000);
    for (const [a, b] of [[ann, bob], [bob, ann]]) {
      await reaches(`${what}: ${a.name} hears ${b.name}`, () => a.hears(b, since), () => a.now, 20_000);
      at.push(a.reports.find((r) => r.at > since && r.engine.heard[b.userId] === b.tone)?.at);
    }
    ok(people.every((p) => p.now.engine.url === lk.url && p.now.channelId === room.id && !p.now.error), `${what}: both apps say so`, people.map((p) => p.now));
    await reaches(`${what}: the call is encrypted for both`, () => people.every((p) => p.now.encryption === "encrypted"), () => people.map((p) => p.now.encryption));
    await reaches(`${what}: their screen rooms are connected`, () => people.every((p) => p.now.screen === "connected"), () => people.map((p) => p.now.screen));
    if (other) ok((await inRoom(other, room.id)).length === 0, `${what}: nobody is left on ${other.id}`);
    return Math.max(...at) - since;
  }

  if (part === "move") await move();
  else await down();

  async function move() {
    let since = Date.now();
    await ann.do("join", lounge.id);
    await bob.do("join", lounge.id);
    await together("a room with no choice", home, away, lounge, since);
    if (failures) throw new Error("no call to move");

    since = Date.now();
    await send(lounge.id, "away");
    console.log(`     (sound both ways ${await together("moved", away, home, lounge, since)} ms after the choice)`);

    await bob.do("mute");
    await reaches("bob is muted", () => bob.now.isMuted && ann.now.engine.heard[bob.userId] == null);
    since = Date.now();
    await send(lounge.id, "home");
    await reaches("moved back with bob muted: both are on home", async () => (await inRoom(home, lounge.id)).join() === both, undefined, 20_000);
    await reaches("bob hears ann there", () => bob.hears(ann, since + 1000), () => bob.now, 20_000);
    await sleep(1500);
    ok(bob.now.isMuted && bob.now.engine.muted, "bob is still muted, in the app and in the call", bob.now);
    ok(!ann.hears(bob, since), "and ann never heard bob on the way");
    const unmuted = Date.now();
    await bob.do("mute");
    await reaches("unmuted, ann hears bob", () => ann.hears(bob, unmuted), () => ann.now);

    // The community's default: for calls that start after it.
    await api("PATCH", `/servers/${community.id}`, { voiceServer: "away" }, owner);
    await sleep(1500);
    ok((await inRoom(home, lounge.id)).join() === both, "a new default leaves the call going on where it is");
  }

  async function down() {
    await api("PATCH", `/servers/${community.id}`, { voiceServer: "away" }, owner);
    let since = Date.now();
    await Promise.all(people.map((p) => p.do("join", den.id)));
    await together("the default, both joining at once", away, home, den, since);

    // The other home's LiveKit dies: the call in it ends, and the next one goes where there is one.
    await stop(away.child);
    const died = Date.now();
    await reaches("their call ends when its LiveKit dies", () => people.every((p) => p.now.channelId === null), () => people.map((p) => p.now), 60_000);
    console.log(`     (${Math.round((Date.now() - died) / 1000)} s after)`);
    since = Date.now();
    await ann.do("join", attic.id);
    await bob.do("join", attic.id);
    await together("with away down, though it is the default", home, null, attic, since);
    for (const p of people) await p.do("leave");
    await away.start();
    await sleep(11_000); // An answer from a voice server stands for ten seconds.
    since = Date.now();
    await ann.do("join", loft.id); // The attic stays where it was for a while (voice_servers.rs, SETTLING).
    await bob.do("join", loft.id);
    await together("away back", away, home, loft, since);
  }
}

try {
  await main();
} catch (e) {
  ok(false, "the test ran to its end", String(e?.stack ?? e));
}
for (const p of people) p.http?.close();
await Promise.all(children.map(stop));
if (process.env.KEEP) console.log(`files in ${out}`);
else rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
console.log(`failures=${failures}`);
process.exit(failures ? 1 : 0);
