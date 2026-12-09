// A member's microphone as a malicious server could forge it (docs/E2EE.md, "No frame skips
// decryption"), for the native engine's test
// (crates/flux-voice, `frames_the_server_marks_as_its_own_never_skip_decryption`): headless
// Chrome with its sound muted and a fake microphone, publishing as the member through
// livekit-client with worker.js in place of its e2ee worker. Prints one JSON line per event
// ({"published"}, {"trailer"}, {"phase"}) and exits after the last phase.
//
//   node scripts/sif-forger/run.mjs URL TOKEN KEY_HEX INDEX
//
// Chrome: FLUX_CHROME, else the macOS app. Everything it starts it stops; its files go in a
// temporary directory, deleted after.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [url, token, key, index] = process.argv.slice(2);
if (!url || !token || !key || index === undefined) {
  console.error("usage: node run.mjs URL TOKEN KEY_HEX INDEX");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const nodeModules = join(repo, "node_modules");
const esbuild = createRequire(join(nodeModules, "noop.js"))("esbuild");
const chromePath = process.env.FLUX_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const out = mkdtempSync(join(tmpdir(), "flux-sif-forger-"));
mkdirSync(join(out, "site"));

let chrome = null;
let http = null;
async function shutdown(code) {
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    const gone = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill("SIGTERM");
    const late = setTimeout(() => chrome.kill("SIGKILL"), 5000);
    await gone;
    clearTimeout(late);
  }
  http?.close();
  rmSync(out, { recursive: true, force: true });
  process.exit(code);
}
process.on("SIGTERM", () => void shutdown(143));
process.on("SIGINT", () => void shutdown(130));
process.on("exit", () => chrome?.exitCode === null && chrome.kill("SIGKILL"));

await esbuild.build({
  entryPoints: [join(here, "page.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  outfile: join(out, "site", "page.js"),
  nodePaths: [nodeModules],
  logLevel: "warning",
});

const files = {
  "/page.html": ["text/html", '<!doctype html><meta charset="utf-8"><script type="module" src="/page.js"></script>'],
  "/page.js": ["text/javascript", () => readFileSync(join(out, "site", "page.js"))],
  "/worker.js": ["text/javascript", () => readFileSync(join(here, "worker.js"))],
};
http = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (req.method === "GET" && path === "/config") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ url, token, key, index: Number(index) }));
  }
  if (req.method === "GET" && files[path]) {
    const [type, body] = files[path];
    res.writeHead(200, { "content-type": type });
    return res.end(typeof body === "function" ? body() : body);
  }
  if (req.method === "POST" && path === "/line") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.end();
      console.log(body);
      let line;
      try {
        line = JSON.parse(body);
      } catch {
        return;
      }
      if (line.phase === "done" || line.error) void shutdown(line.error ? 1 : 0);
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));

chrome = spawn(chromePath, [
  "--headless=new",
  "--mute-audio",
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  "--autoplay-policy=no-user-gesture-required",
  "--no-first-run",
  "--no-default-browser-check",
  `--user-data-dir=${join(out, "profile")}`,
  "--remote-debugging-port=0",
  `http://127.0.0.1:${http.address().port}/page.html`,
], { stdio: ["ignore", "ignore", "ignore"] });
setTimeout(() => {
  console.log(JSON.stringify({ error: "the forger never finished (60 s)" }));
  void shutdown(1);
}, 60_000);
