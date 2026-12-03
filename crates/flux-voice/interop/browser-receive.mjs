// Records what a livekit-client receiver (headless Chromium) hears in a room, to check that the
// browser build interoperates with the native client. Pair it with the voice_publish example:
//
//   cargo run --release -p flux-voice --example voice_publish -- --room interop --seconds 25 ...
//   node crates/flux-voice/interop/browser-receive.mjs --room interop --seconds 15 --out received.wav
//
// The other direction: with --publish <wav> the browser publishes that file as its microphone
// (Chromium's fake capture device, no echo cancellation or noise suppression) for --seconds
// while the native client records what it hears:
//
//   cargo run -p flux-voice --example voice_publish -- --listen --room interop --seconds 15 --out <dir>
//   node crates/flux-voice/interop/browser-receive.mjs --room interop --seconds 20 --publish clip.wav
//
// End-to-end encryption (docs/E2EE.md): --e2ee-key <identity>:<index>:<hex> (repeatable) gives
// the browser a participant's frame key, 32 bytes as 64 hex digits, installed through the app's
// own FluxKeyProvider (src/lib/e2ee/livekit-keys.ts, bundled here with esbuild against the UMD
// build) with livekit-client's E2EE worker, exactly as the app does. --e2ee turns encryption on
// with no keys at all. For --publish, the key under the browser's own identity (--identity) is
// the one it sends with. For example, the native publisher and the browser holding its key:
//
//   voice_publish -- --room e2ee-x --e2ee-key <hex> --key-index 0 ...
//   browser-receive.mjs --room e2ee-x --e2ee-key native-publisher:0:<hex>
//
// The result line is JSON: who was heard, the publication's encryption (0 none, 1 GCM), the level
// overall and per --window ms (wall-clock aligned: `startedAt` is the first sample's time in ms),
// and livekit-client's encryption errors and status changes.
//
// Options: --url, --key, --secret, --room, --seconds, --out, --publish <wav>, --identity,
// --e2ee, --e2ee-key (repeatable), --window <ms>, --chromium <executable>.
// Uses the repository's node_modules (Playwright's Chromium, livekit-client's UMD build and its
// E2EE worker, esbuild).

import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const repeatable = new Set(["e2ee-key"]);
const flags = new Set(["e2ee"]);
const args = { "e2ee-key": [] };
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (!arg.startsWith("--")) continue;
  const name = arg.slice(2);
  if (flags.has(name)) args[name] = true;
  else if (repeatable.has(name)) args[name].push(process.argv[++i]);
  else args[name] = process.argv[++i];
}
const url = args.url ?? "ws://127.0.0.1:7890";
const key = args.key ?? "fluxdevkey";
const secret = args.secret ?? "fluxdevsecret_that_is_at_least_32chars_long";
const room = args.room ?? "interop";
const seconds = Number(args.seconds ?? 15);
const out = args.out ?? "received.wav";
const publish = args.publish;
const identity = args.identity ?? `browser-${Date.now()}`;
const windowMs = Number(args.window ?? 500);

/** `<identity>:<index>:<hex>`; the identity may contain colons. */
function parseKey(spec) {
  const m = /^(.*):(\d+):([0-9a-fA-F]{64})$/.exec(spec ?? "");
  if (!m) throw new Error(`--e2ee-key ${spec}: expected <identity>:<index>:<64 hex digits>`);
  return { identity: m[1], index: Number(m[2]), hex: m[3] };
}
const keys = args.e2ee || args["e2ee-key"].length ? args["e2ee-key"].map(parseKey) : undefined;

/** A LiveKit access token (HS256 JWT), subscribe-only unless `canPublish`. */
function token(identity, canPublish = false) {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({
    iss: key, sub: identity, name: identity, nbf: now - 10, exp: now + 3600,
    video: { roomJoin: true, room, canSubscribe: true, canPublish },
  })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

function wav16(samples, rate) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const dbfs = (samples) => {
  let e = 0;
  for (const v of samples) e += v * v;
  return Math.round(10 * Math.log10(e / Math.max(1, samples.length) + 1e-12) * 10) / 10;
};

// The app's key provider, unchanged: `livekit-client` resolves to the UMD build's global, so the
// class extends the same BaseKeyProvider the page's Room uses.
const keysBundle = await build({
  entryPoints: [join(root, "src/lib/e2ee/livekit-keys.ts")],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "FluxKeys",
  target: "es2020",
  logLevel: "warning",
  plugins: [{
    name: "livekit-client-global",
    setup(b) {
      b.onResolve({ filter: /^livekit-client$/ }, () => ({ path: "livekit-client", namespace: "umd-global" }));
      b.onLoad({ filter: /.*/, namespace: "umd-global" }, () => ({ contents: "module.exports = window.LivekitClient;", loader: "js" }));
    },
  }],
});

const lk = join(root, "node_modules/livekit-client/dist");
const files = {
  "/receiver.html": [() => readFileSync(join(here, "receiver.html")), "text/html"],
  "/livekit-client.umd.js": [() => readFileSync(join(lk, "livekit-client.umd.js")), "text/javascript"],
  "/livekit-client.e2ee.worker.js": [() => readFileSync(join(lk, "livekit-client.e2ee.worker.js")), "text/javascript"],
  "/flux-keys.js": [() => keysBundle.outputFiles[0].text, "text/javascript"],
};
const server = createServer((req, res) => {
  const file = files[req.url];
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": file[1] }).end(file[0]());
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const page_url = `http://127.0.0.1:${server.address().port}/receiver.html`;

// --chromium <path> uses an already installed Chromium instead of Playwright's pinned build.
const browser = await chromium.launch({
  args: [
    "--autoplay-policy=no-user-gesture-required",
    ...(publish
      ? ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${publish}%noloop`]
      : []),
  ],
  ...(args.chromium && { executablePath: args.chromium }),
});
try {
  const page = await browser.newPage();
  page.on("console", (m) => process.stderr.write(`[page] ${m.text()}\n`));
  await page.goto(page_url);
  if (publish) {
    const sent = await page.evaluate(([u, t, s, k]) => window.publish(u, t, s, k), [url, token(identity, true), seconds, keys]);
    console.log(JSON.stringify({ identity, ...sent }));
    process.exit(0);
  }
  const result = await page.evaluate(
    ([u, t, s, k]) => window.receive(u, t, s, k),
    [url, token(identity), seconds, keys],
  );
  const samples = new Float32Array(Buffer.from(result.data, "base64").buffer.slice(0));
  writeFileSync(out, wav16(samples, result.sampleRate));
  const step = Math.round((result.sampleRate * windowMs) / 1000);
  const windows = [];
  for (let i = 0; i + step <= samples.length; i += step) windows.push(dbfs(samples.subarray(i, i + step)));
  console.log(JSON.stringify({
    from: result.from,
    encryption: result.encryption,
    sampleRate: result.sampleRate,
    seconds: samples.length / result.sampleRate,
    rmsDbfs: dbfs(samples),
    startedAt: result.startedAt,
    windowMs,
    windows,
    encryptionLog: result.encryptionLog,
    out,
  }));
} finally {
  await browser.close();
  server.close();
}
