// The headless viewer test (docs/E2EE.md, "Screen share in the webview"): a private LiveKit
// server, headless Chrome with its sound muted, and page.ts, the desktop app's screen share viewer
// built from the app's own code, watching six publishers (page.ts says who). It passes when the
// one member sending under a current key is shown and decoded, and nobody else is shown; nothing
// unencrypted, flag-spoofed or under a destroyed key reaches the decoder at all.
//
//   node scripts/e2ee-viewer-test/run.mjs              the patched worker: must pass
//   node scripts/e2ee-viewer-test/run.mjs --unpatched  livekit-client's worker as shipped, to see
//                                                      the attack it stops (prints what got through)
//
// Needs livekit-server on PATH (or LIVEKIT_SERVER) and Chrome (FLUX_CHROME, else the macOS app).
// Everything it starts it stops, by PID; its files go in a temporary directory, deleted after.
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, createConnection } from "node:net";
import { createServer as createHttp } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const nodeModules = join(repo, "node_modules");
const require = createRequire(join(nodeModules, "noop.js"));
const esbuild = require("esbuild");
const patched = !process.argv.includes("--unpatched");
const chromePath = process.env.FLUX_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const livekitPath = process.env.LIVEKIT_SERVER ?? "livekit-server";
const out = mkdtempSync(join(tmpdir(), "flux-viewer-test-"));
const site = join(out, "site");
mkdirSync(site);

const children = [];
const running = (child) => child.exitCode === null && child.signalCode === null && !!child.pid;
function signal(child, name) {
  if (!running(child)) return;
  try {
    process.kill(child.pid, name);
  } catch {
    // gone already
  }
}
/** Stops what this test started (by PID), waits for it to go, removes its files and exits. */
async function shutdown(code) {
  const gone = children.map((child) => (running(child) ? new Promise((resolve) => child.once("exit", resolve)) : null));
  for (const child of children) signal(child, "SIGTERM");
  const late = setTimeout(() => children.forEach((child) => signal(child, "SIGKILL")), 5000);
  await Promise.all(gone);
  clearTimeout(late);
  rmSync(out, { recursive: true, force: true });
  process.exit(code);
}
process.on("exit", () => children.forEach((child) => signal(child, "SIGKILL")));
process.on("SIGINT", () => void shutdown(130));
process.on("uncaughtException", (err) => {
  console.error("FAILED:", err);
  void shutdown(1);
});
process.on("unhandledRejection", (err) => {
  console.error("FAILED:", err);
  void shutdown(1);
});

const log = (...parts) => console.log(new Date().toISOString().slice(11, 23), ...parts);

function freePort() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, ms = 15_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const open = await new Promise((resolve) => {
      const socket = createConnection({ port, host: "127.0.0.1" }, () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (open) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`nothing listening on ${port}`);
}

/** A LiveKit access token, as flux-server signs them (HS256). */
function token(key, secret, identity, room) {
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: key, sub: identity, name: identity, nbf: now - 5, exp: now + 600,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true },
  };
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

// LiveKit, on ports of its own.
const [lkPort, rtcTcp, httpPort] = [await freePort(), await freePort(), await freePort()];
const udpStart = 52000 + Math.floor(Math.random() * 2000);
const apiKey = "viewertest";
const apiSecret = "viewertest_secret_that_is_at_least_32_chars";
writeFileSync(
  join(out, "livekit.yaml"),
  [
    `port: ${lkPort}`,
    `keys:`,
    `  ${apiKey}: ${apiSecret}`,
    `rtc:`,
    `  port_range_start: ${udpStart}`,
    `  port_range_end: ${udpStart + 60}`,
    `  tcp_port: ${rtcTcp}`,
    `  node_ip: 127.0.0.1`,
    `  use_external_ip: false`,
    `room:`,
    `  auto_create: true`,
    `logging:`,
    `  level: warn`,
  ].join("\n"),
);
const livekit = spawn(livekitPath, ["--config", join(out, "livekit.yaml"), "--bind", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"] });
children.push(livekit);
livekit.stderr.on("data", (d) => {
  const text = String(d);
  if (/error|panic/i.test(text)) process.stdout.write(`livekit: ${text}`);
});
livekit.on("exit", (code) => code && log("livekit exited", code));
await waitForPort(lkPort);
log(`livekit on ${lkPort} (pid ${livekit.pid})`);

// The page, the app's code with it, and the two workers: as shipped, and as the app bundles it.
const workerSource = readFileSync(join(nodeModules, "livekit-client/dist/livekit-client.e2ee.worker.mjs"), "utf8");
const livekitVersion = JSON.parse(readFileSync(join(nodeModules, "livekit-client/package.json"), "utf8")).version;
await esbuild.build({
  entryPoints: [join(repo, "src/lib/e2ee/worker-patch.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: join(out, "worker-patch.mjs"),
  logLevel: "warning",
});
const { patchE2eeWorker } = await import(pathToFileURL(join(out, "worker-patch.mjs")).href);
writeFileSync(join(site, "e2ee-worker.js"), workerSource);
writeFileSync(join(site, "e2ee-worker.patched.js"), patchE2eeWorker(workerSource, livekitVersion));
await esbuild.build({
  entryPoints: [join(here, "page.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  outfile: join(site, "page.js"),
  alias: { "@": join(repo, "src") },
  nodePaths: [nodeModules],
  logLevel: "warning",
});
writeFileSync(join(site, "page.html"), `<!doctype html><meta charset="utf-8"><title>viewer test</title><script type="module" src="/page.js"></script>`);

const room = "lounge:screen";
const config = {
  url: `ws://127.0.0.1:${lkPort}`,
  room,
  patched,
  tokens: Object.fromEntries(["me", "carol", "mallory", "bob", "dave", "erin", "frank"].map((who) => [who, token(apiKey, apiSecret, who, room)])),
};

let finish;
const finished = new Promise((resolve) => (finish = resolve));
const types = { ".html": "text/html", ".js": "text/javascript" };
const http = createHttp((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (req.method === "GET" && path === "/config") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(config));
  }
  if (req.method === "GET" && ["/page.html", "/page.js", "/e2ee-worker.js", "/e2ee-worker.patched.js"].includes(path)) {
    res.writeHead(200, { "content-type": types[path.slice(path.lastIndexOf("."))] });
    return res.end(readFileSync(join(site, path.slice(1))));
  }
  if (req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.end();
      if (path === "/log") log("page:", body);
      if (path === "/report") finish(JSON.parse(body));
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((resolve) => http.listen(httpPort, "127.0.0.1", resolve));

// Chrome, headless, silent, with a profile of its own.
const profile = join(out, "chrome-profile");
const chrome = spawn(chromePath, [
  "--headless=new",
  "--mute-audio",
  "--no-first-run",
  "--no-default-browser-check",
  "--autoplay-policy=no-user-gesture-required",
  "--use-fake-ui-for-media-stream",
  `--user-data-dir=${profile}`,
  "--remote-debugging-port=0",
  `http://127.0.0.1:${httpPort}/page.html`,
], { stdio: ["ignore", "ignore", "pipe"] });
children.push(chrome);
chrome.stderr.on("data", () => {});
log(`chrome (pid ${chrome.pid}) on the ${patched ? "patched" : "unpatched"} worker`);

const timeout = setTimeout(() => finish({ error: "the page never reported (60 s)" }), 60_000);
const report = await finished;
clearTimeout(timeout);
http.close();

if (report.error) {
  log("FAILED:", report.error);
  await shutdown(1);
}
const { seen } = report;
for (const [who, s] of Object.entries(seen)) {
  log(`${who.padEnd(8)} shown=${s.shown} paintedFrames=${s.shownFrames} decoded=${s.framesDecoded} packets=${s.packetsReceived} decryptedAt=[${[...new Set(s.decryptedReports)]}]`);
}

const failures = [];
const expect = (ok, what) => ok || failures.push(what);
if (patched) {
  expect(seen.carol.shown && seen.carol.shownFrames > 0 && seen.carol.framesDecoded > 0, "carol (a member, current key) is shown and painted");
  for (const who of ["mallory", "bob", "dave", "erin", "frank"]) {
    expect(seen[who].packetsReceived > 0, `${who}'s stream reached the viewer (or the test proves nothing)`);
    expect(!seen[who].shown && seen[who].shownFrames === 0, `${who} is never shown`);
  }
  // Nothing in clear, flag-spoofed or under a destroyed key reaches the decoder.
  for (const who of ["mallory", "bob", "dave"]) expect(seen[who].framesDecoded === 0, `nothing of ${who}'s is decoded`);
  // A key the ring still had decrypts, and only the gate keeps it off screen.
  for (const who of ["erin", "frank"]) expect(seen[who].framesDecoded > 0, `${who}'s frames decrypt (the gate alone holds them back)`);
} else {
  // As shipped: the server's word decides, so clear frames reach the decoder.
  expect(seen.mallory.framesDecoded > 0 || seen.bob.framesDecoded > 0, "the unpatched worker lets clear frames through");
  expect(Object.values(seen).every((s) => !s.shown), "an unpatched worker reports nothing, so the gate shows nothing");
}

if (failures.length) {
  for (const f of failures) log("FAILED:", f);
  await shutdown(1);
}
log(patched ? "PASS: only the member under a current key is shown; nothing in clear is decoded" : "unpatched: the attack gets through to the decoder, and the gate still shows nothing");
await shutdown(0);
