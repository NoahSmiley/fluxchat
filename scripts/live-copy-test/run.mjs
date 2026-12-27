// The live copy test (docs/ARCHITECTURE.md, "The live copy"): two real flux-server processes, main and
// its copy. People sign in, write and upload on main, which is then killed without warning. The copy
// is started as main and must have all of it, sign-ins included; the old main comes back as its copy.
// Prints one line a check, then failures=N.
//
//   node scripts/live-copy-test/run.mjs      (after cargo build -p flux-server, or with FLUX_SERVER_BIN)
//
// Everything it starts it stops, by PID; its files go in a temporary directory, deleted after (kept
// with KEEP=1).
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const exe = process.platform === "win32" ? ".exe" : "";
const program = resolve(process.env.FLUX_SERVER_BIN ?? join(repo, `target/debug/flux-server${exe}`));
const out = mkdtempSync(join(tmpdir(), "flux-live-copy-"));
const KEY = "a-key-only-this-test-uses-0123456789";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(what, ok, got) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || got === undefined ? "" : `: ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
}
async function eventually(what, test) {
  let got;
  for (const until = Date.now() + 20_000; Date.now() < until; await sleep(100)) {
    got = await test().catch((e) => e.message);
    if (got === true) return check(what, true);
  }
  check(what, false, got);
}

async function freePort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

const nodes = {};
for (const id of ["noah", "trevor"]) {
  const port = await freePort();
  const dir = join(out, id);
  mkdirSync(dir);
  nodes[id] = { id, port, dir, url: `http://127.0.0.1:${port}` };
}
const other = (node) => (node === nodes.noah ? nodes.trevor : nodes.noah);

async function start(node, main) {
  const peer = other(node);
  const child = spawn(program, [], {
    // Not the repository, whose .env the server would read.
    cwd: node.dir,
    env: {
      ...process.env,
      HOST: "127.0.0.1", PORT: String(node.port), PUBLIC_URL: node.url, BETTER_AUTH_SECRET: "e2e-live-copy",
      DATABASE_PATH: join(node.dir, "flux.db"), UPLOAD_DIR: join(node.dir, "uploads"), YT_DLP: "no-yt-dlp-here",
      SERVER_ID: node.id, SERVER_NAME: node.id, MAIN_SERVER: main.id,
      PEERS: JSON.stringify([{ id: peer.id, name: peer.id, url: peer.url, key: KEY }]),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = createWriteStream(join(out, `${node.id}.log`), { flags: "a" });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  node.child = child;
  for (let n = 0; n < 100; n++) {
    if (await fetch(`${node.url}/api/servers`).then(() => true, () => false)) return;
    await sleep(100);
  }
  throw new Error(`${node.id} didn't start: see ${out}`);
}
/** Without a word: as when the power goes. */
async function kill(node) {
  if (!node.child || node.child.exitCode !== null || node.child.signalCode !== null) return;
  const gone = new Promise((r) => node.child.once("exit", r));
  node.child.kill("SIGKILL");
  await gone;
}

async function call(node, token, method, path, body) {
  const form = body instanceof FormData;
  const res = await fetch(`${node.url}/api${path}`, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && !form && { "content-type": "application/json" }) },
    body: form ? body : body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text };
}
const signUp = async (node, username) =>
  (await call(node, null, "POST", "/auth/test-signup", { email: `${username}@flux.local`, username })).body.token;

try {
  const { noah, trevor } = nodes;
  await start(noah, noah);
  const [ann, bob] = [await signUp(noah, "ann"), await signUp(noah, "bob")];
  const server = (await call(noah, ann, "GET", "/servers")).body[0];
  const channels = (await call(noah, ann, "GET", `/servers/${server.id}/channels`)).body;
  const talk = channels.find((c) => c.type === "text").id;
  const say = (node, token, content) => call(node, token, "POST", `/channels/${talk}/messages`, { content });
  const texts = async (node, token) => (await call(node, token, "GET", `/channels/${talk}/messages`)).body.items.map((m) => m.content).sort();
  const has = (dir, name) => readdirSync(join(dir, "uploads")).includes(name);
  check("a message on main", (await say(noah, ann, "before the copy")).status < 300);

  await start(trevor, noah);
  check("the copy answers people nothing", (await call(trevor, ann, "GET", "/servers")).status === 421);
  await eventually("main sees its copy is current", async () => {
    const list = (await call(noah, ann, "GET", "/files/servers")).body;
    return list[1]?.copy?.standing === "current" || list;
  });

  const form = new FormData();
  const bytes = new Uint8Array(3_000_000).map((_, n) => (n * 7) % 256);
  form.append("file", new Blob([bytes], { type: "application/octet-stream" }), "notes.bin");
  const file = (await call(noah, bob, "POST", "/upload", form)).body;
  await eventually("an upload is copied", async () => has(trevor.dir, `${file.id}.bin`));

  // Forty messages, and main dies half a second after the last.
  for (let n = 0; n < 40; n++) await say(noah, n % 2 ? ann : bob, `message ${n}`);
  const all = await texts(noah, ann);
  check("main has them all", all.length === 41, all.length);
  await sleep(500);
  await kill(noah);
  await kill(trevor);

  await start(trevor, trevor);
  check("the copy, now main, has every message", JSON.stringify(await texts(trevor, ann)) === JSON.stringify(all));
  check("ann and bob are still signed in", (await call(trevor, bob, "GET", "/servers")).body[0]?.id === server.id);
  const search = (await call(trevor, ann, "GET", `/servers/${server.id}/messages/search?q=copy`)).body;
  check("search finds the old ones", JSON.stringify(search).includes("before the copy"), search);
  const copied = new Uint8Array(await (await fetch(`${trevor.url}/api/files/${file.id}/notes.bin`)).arrayBuffer());
  check("the upload is the same", copied.length === bytes.length && copied.every((b, n) => b === bytes[n]));
  check("people write on", (await say(trevor, bob, "after the change")).status < 300);

  await start(noah, trevor);
  await eventually("the old main is its copy", async () => {
    const list = (await call(trevor, ann, "GET", "/files/servers")).body;
    return list[1]?.copy?.standing === "current" || list;
  });
  check("what the old main had is kept beside it", readdirSync(noah.dir).some((name) => name.includes(".before-copy-")));
  await kill(trevor);
  await kill(noah);
  await start(noah, noah);
  check("and back again, nothing is lost", (await texts(noah, ann)).length === 42);
} catch (e) {
  check(`it ran: ${e.stack}`, false);
} finally {
  await Promise.all(Object.values(nodes).map(kill));
  if (!process.env.KEEP) rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(`failures=${failures}`);
process.exit(failures ? 1 : 0);
