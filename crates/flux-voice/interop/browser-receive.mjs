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
// Options: --url, --key, --secret, --room, --seconds, --out, --publish <wav>,
// --chromium <executable>.
// Uses the repository's node_modules (Playwright's Chromium and livekit-client's UMD build).

import { chromium } from "@playwright/test";
import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []),
);
const url = args.url ?? "ws://127.0.0.1:7890";
const key = args.key ?? "fluxdevkey";
const secret = args.secret ?? "fluxdevsecret_that_is_at_least_32chars_long";
const room = args.room ?? "interop";
const seconds = Number(args.seconds ?? 15);
const out = args.out ?? "received.wav";
const publish = args.publish;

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

const files = {
  "/receiver.html": [join(here, "receiver.html"), "text/html"],
  "/livekit-client.umd.js": [join(root, "node_modules/livekit-client/dist/livekit-client.umd.js"), "text/javascript"],
};
const server = createServer((req, res) => {
  const file = files[req.url];
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": file[1] }).end(readFileSync(file[0]));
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
    const sent = await page.evaluate(([u, t, s]) => window.publish(u, t, s), [url, token(`browser-${Date.now()}`, true), seconds]);
    console.log(JSON.stringify(sent));
    process.exit(0);
  }
  const result = await page.evaluate(
    ([u, t, s]) => window.receive(u, t, s),
    [url, token(`browser-${Date.now()}`), seconds],
  );
  const samples = new Float32Array(Buffer.from(result.data, "base64").buffer.slice(0));
  writeFileSync(out, wav16(samples, result.sampleRate));
  const rms = Math.sqrt(samples.reduce((a, v) => a + v * v, 0) / samples.length);
  console.log(JSON.stringify({ from: result.from, sampleRate: result.sampleRate, seconds: samples.length / result.sampleRate, rmsDbfs: 20 * Math.log10(rms + 1e-12), out }));
} finally {
  await browser.close();
  server.close();
}
