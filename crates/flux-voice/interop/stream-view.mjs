// The stream harness's browser side, run by crates/flux-voice/examples/stream_e2e.rs (it can
// also run on its own). Headless Chromium with livekit-client, the app's FluxKeyProvider and
// livekit-client's E2EE worker, as in browser-receive.mjs.
//
// Viewer (default): watches the first screen share in the room for --seconds, reads the stamp
// of every decoded frame (stream-viewer.html) and prints one JSON line:
//   { codec, frames: [[frame, latencyUs, width, height], ...], unstamped, webrtc: {...} }
// and writes every --quality-every'th frame's luma to --dump as <frame>_<w>x<h>.y.
//
// --publish: the old path, a stamped canvas published with the webview's screen share
// settings (H.264, one layer), --size WxH@FPS, --bitrate kbps; prints the sender's stats.
//
// Options: --url, --token, --seconds, --e2ee-key <identity>:<index>:<hex> (repeatable),
// --e2ee, --dump <dir>, --quality-every <n>, --chromium <executable>.

import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const repeatable = new Set(["e2ee-key"]);
const flags = new Set(["e2ee", "publish"]);
const args = { "e2ee-key": [] };
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (!arg.startsWith("--")) continue;
  const name = arg.slice(2);
  if (flags.has(name)) args[name] = true;
  else if (repeatable.has(name)) args[name].push(process.argv[++i]);
  else args[name] = process.argv[++i];
}
const seconds = Number(args.seconds ?? 15);
const qualityEvery = Number(args["quality-every"] ?? 0);

function parseKey(spec) {
  const m = /^(.*):(\d+):([0-9a-fA-F]{64})$/.exec(spec ?? "");
  if (!m) throw new Error(`--e2ee-key ${spec}: expected <identity>:<index>:<64 hex digits>`);
  return { identity: m[1], index: Number(m[2]), hex: m[3] };
}
const keys = args.e2ee || args["e2ee-key"].length ? args["e2ee-key"].map(parseKey) : undefined;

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
  "/stream-viewer.html": [() => readFileSync(join(here, "stream-viewer.html")), "text/html"],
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
const pageUrl = `http://127.0.0.1:${server.address().port}/stream-viewer.html`;

const browser = await chromium.launch({
  args: ["--autoplay-policy=no-user-gesture-required", "--enable-features=WebRtcAllowH265Receive"],
  ...(args.chromium && { executablePath: args.chromium }),
});
try {
  const page = await browser.newPage();
  page.on("console", (m) => process.stderr.write(`[page] ${m.text()}\n`));
  if (args.dump) {
    await page.exposeFunction("dumpLuma", (frame, w, h, b64) => {
      writeFileSync(join(args.dump, `${frame}_${w}x${h}.y`), Buffer.from(b64, "base64"));
    });
  }
  await page.goto(pageUrl);
  if (args.publish) {
    const [w, rest] = (args.size ?? "1920x1080@60").split("x");
    const [h, fps] = rest.split("@");
    const out = await page.evaluate(
      ([u, t, s, k, w, h, f, b]) => window.publish(u, t, s, k, w, h, f, b),
      [args.url, args.token, seconds, keys, Number(w), Number(h), Number(fps), Number(args.bitrate ?? 6000)],
    );
    console.log(JSON.stringify(out));
  } else {
    const out = await page.evaluate(
      ([u, t, s, k, q]) => window.view(u, t, s, k, q),
      [args.url, args.token, seconds, keys, args.dump ? qualityEvery : 0],
    );
    console.log(JSON.stringify(out));
  }
} finally {
  await browser.close();
  server.close();
}
