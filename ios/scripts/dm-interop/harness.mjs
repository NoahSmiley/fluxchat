// The DM interop test's harness (ios/scripts/dmtest.sh): the "desktop computers" the iPhone app
// talks to in the simulator. Each desktop peer is one computer signed in to one account, running
// the desktop's own DM code in a Node process of its own (peer.ts). `host` owns the server (signed in
// through test-signup, no computer) and invites the others, who make their accounts with the codes
// as people do. Everything is on 127.0.0.1: flux-server FLUX_SERVER (5390), this HARNESS_PORT (5392).
//
// People: `tim` is the phone's account, with a desktop peer `tim-desktop`; `maya` has `maya-desktop`.
// The phone signs in with a token made through test-signup for tim's `user.email`, the same user the
// peer signs in to with the password. Where a
// request names an account, `tim`/`maya` and `tim-desktop`/`maya-desktop` both do.
//
// JSON in and out. A refusal by the desktop's code (it wouldn't send, a password didn't work) is
// 409 {error, kind}, kind the desktop's error class (SendHeld, DMKeysLocked...); a request the
// harness can't do is 400 or 404 {error}; 500 for anything else.
//
//   GET  /health                 {ok: true}, once the bundles are built
//   POST /setup                  fresh accounts, each made with an invite on its peer and set up, the DM
//                                tim-maya made, and maya-desktop has sent tim "hello from the
//                                desktop": {tim: {userId, username, email, password, token},
//                                maya: {userId, username}, dmChannelId}. Each call starts over with
//                                new accounts (tim-2, maya-2 and so on).
//   GET  /setup                  what the last POST /setup answered (tim's token as made then)
//   POST /token {peer: "tim"}    a new Flux session token for that account (test-signup): {token}
//   POST /send {from, to, text}  from "maya-desktop" | "tim-desktop", to "tim" | "maya" | "self" (the
//                                sender's notes, POST /api/dms with their own id); answered once
//                                the server stored it: {id, dmChannelId}
//   GET  /messages?peer=maya-desktop&with=tim|self
//                                the conversation as that peer reads it now: history fetched again,
//                                each decrypted by its DMKeyAccount: [{id, senderId, text, createdAt}]
//   GET  /delivered?peer=        the dm_message events that peer's gateway got, as decrypted then
//   POST /change-password {peer, newPassword}
//                                src/stores/crypto.ts changePassword on that peer (it rotates there;
//                                the account's other sessions end, the phone's too): {ok: true}
//   POST /reset {peer, newPassword}
//                                host makes a password code for that account, and it is used to choose
//                                the new password: on that peer (tim-desktop), or, for an account (tim),
//                                on a computer that has none of its keys: {epoch}
//   POST /enter-password {peer, password}
//                                src/stores/crypto.ts enterPassword on that peer: {ok: true}
//   POST /sign-in {peer, password?}
//                                that peer signs in again with the password (its account's as the
//                                harness knows it, if none is given) and starts, as the desktop's
//                                sign-in page after its session ended: {userId, username, mode}
//   POST /reconnect {peer}       that peer's gateway drops and connects again, which starts the DM
//                                keys again and checks the vault's epoch: {userId, mode}
//   GET  /safety-code?peer=maya-desktop&with=tim
//                                {code, keyId, verified}: the code that peer shows for the other
//   POST /accept {peer, of, verified?, keyId?}
//                                that peer accepts the other's key: `keyId`, else the one its key
//                                change notice shows, else (verified) the one its code is for:
//                                {accepted, keyId}
//   GET  /state?peer=            {mode, notices, alert, joined, passwordChanged, stuck, serverBehind,
//                                signedIn, sessionValid, gateway, userId, username, email}: its
//                                src/stores/crypto.ts state (notices by user id, as the store has
//                                them; joined: computers announced as added to the account)
//   GET  /devices?peer=          the account's computers as that peer lists them (Settings,
//                                Privacy): [{id, name, platform, addedAt, lastSeen, current}]
//   POST /forge {kind, dmChannelId, messageId?}
//                                a message no key of the conversation should open as genuine, stored
//                                by the server: "wrong-key" (maya-desktop's session sends tim a v2
//                                message sealed with a fresh key pair, its header naming that key),
//                                "tampered" (a stored ciphertext of the conversation, the newest or
//                                `messageId`, has a byte flipped in flux.db), "copy" (a stored v2
//                                ciphertext, the newest or `messageId`, stored again under a new id
//                                in flux.db): {id}
//   GET  /db                     every row of dm_messages ({id, dmChannelId, senderId, ciphertext}),
//                                and plaintextFound: whether a text sent (by a peer, or POSTed to
//                                /texts) of 8 or more UTF-8 bytes is in any column of any row of
//                                dm_messages, dm_key_shares or dm_key_backups, as its UTF-8, its
//                                base64 or its base64url (`found` says where)
//                                And secretsFound: which passwords and codes' digits used so far are
//                                anywhere in flux.db or its write-ahead log, in those forms
//   POST /texts {text}           a text the test typed, for /db to look for
//   POST /quit                   stops the peers and the harness
//
//   node harness.mjs   (FLUX_SERVER, HARNESS_PORT, FLUX_DB, OUT, FLUX_NODE_MODULES;
//                       PEER_DEBUG=1 puts the desktop's debug log, src/lib/debug.ts, in the peers' output)
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundle, src } from "./bundle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const server = process.env.FLUX_SERVER ?? "http://127.0.0.1:5390";
const port = Number(process.env.HARNESS_PORT ?? 5392);
const dbPath = process.env.FLUX_DB;
const out = process.env.OUT ?? mkdtempSync(join(tmpdir(), "flux-dm-"));
const bundles = join(out, "bundles");
mkdirSync(bundles, { recursive: true });

function log(...parts) {
  console.log(new Date().toISOString().slice(11, 23), ...parts);
}

class Failure extends Error {
  constructor(status, message, kind) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

async function call(base, method, path, body, token) {
  const answer = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// ---- The desktop's code, bundled once ----

log("bundling the desktop's code");
const peerBundle = await bundle({
  entry: join(here, "peer.ts"),
  outfile: join(bundles, "peer.mjs"),
  define: { "import.meta.env.VITE_SERVER_URL": JSON.stringify(server), "import.meta.env.VITE_API_PORT": '""' },
  stubs: { "@tauri-apps/api/core": join(here, "tauri-stub.ts") },
});
const passwords = await import(pathToFileURL(await bundle({
  contents: `export { passwordProblem } from "@/lib/password/rules.js";
    export { derivePasswordKeys, ISSUED_KDF, newSalt } from "@/lib/password/derive.js";`,
  outfile: join(bundles, "password.mjs"),
})).href);
const wasm = join(src, "lib/e2ee/pkg/flux_e2ee_bg.wasm");

// ---- Peers ----

class Peer {
  constructor(name, account, address, deviceName) {
    Object.assign(this, { name, account, address, deviceName });
    this.next = 1;
    this.waiting = new Map();
  }

  start() {
    this.child = fork(peerBundle, [], {
      env: { ...process.env, PEER_NAME: this.name, PEER_ADDRESS: this.address, PEER_DEVICE_NAME: this.deviceName, WASM_PATH: wasm },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    for (const stream of [this.child.stdout, this.child.stderr]) {
      let rest = "";
      stream.on("data", (chunk) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop();
        for (const line of lines) if (line.trim()) console.log(line.includes(`[${this.name}]`) ? line : `[${this.name}] ${line}`);
      });
    }
    this.child.on("exit", (code, signal) => {
      log(`${this.name} exited`, code ?? signal);
      for (const { reject } of this.waiting.values()) reject(new Failure(500, `${this.name} exited`));
      this.waiting.clear();
    });
    return new Promise((resolve, reject) => {
      this.child.on("message", (message) => {
        if (message.ready) return resolve();
        const waiter = this.waiting.get(message.id);
        if (!waiter) return;
        this.waiting.delete(message.id);
        if (message.ok) waiter.resolve(message.value);
        else waiter.reject(new Failure(409, message.error, message.kind));
      });
      this.child.on("error", reject);
      setTimeout(() => reject(new Failure(500, `${this.name} didn't start`)), 30_000);
    });
  }

  call(op, args = {}, timeout = 180_000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Failure(500, `${this.name} didn't answer ${op} in ${timeout / 1000} s`));
      }, timeout);
      this.waiting.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.child.send({ id, op, args });
    });
  }

  stop() {
    if (this.child && this.child.exitCode === null) this.child.kill("SIGTERM");
  }
}

// ---- The people ----

/** Passwords as Flux would take them (src/lib/password/rules.ts): 12 or more characters, nothing common. */
const PASSWORDS = { tim: "lantern orbit cedar 42", maya: "violet harbor kites 7" };
let run = 0;
/** The last setup: {accounts: {tim, maya}, peers: Map, dmChannelId, answer}. */
let current = null;
/** Every text sent through here or POSTed to /texts: /db looks for them. */
const texts = new Set();
/** Every password and code used: none may be in the server's files. */
const secrets = new Set();
/** The server's owner, who invites the rest: {token, serverId}, once asked for. */
let host = null;
const theHost = () => (host ??= signInHost());

async function signInHost() {
  const { token } = await call(server, "POST", "/api/auth/test-signup", { email: "host@flux.local", username: "host" });
  const [community] = await call(server, "GET", "/api/servers", undefined, token);
  if (community?.role !== "owner") throw new Failure(500, "host doesn't own the server: it isn't a fresh one");
  return { token, serverId: community.id };
}

/** A code made by the owner at `path` (under the server's): its digits. */
async function newCode(path) {
  const { token, serverId } = await theHost();
  const { code } = await call(server, "POST", `/api/servers/${serverId}/${path}`, {}, token);
  secrets.add(code);
  return code;
}

function accountName(peer) {
  const name = String(peer ?? "").replace(/-desktop$/, "");
  if (!current) throw new Failure(400, "POST /setup first");
  if (!current.accounts[name]) throw new Failure(404, `no account or peer ${peer}`);
  return name;
}

function peerNamed(peer) {
  const p = current?.peers.get(String(peer));
  if (!p) throw new Failure(current ? 404 : 400, current ? `no peer ${peer} (tim-desktop or maya-desktop)` : "POST /setup first");
  return p;
}

/** The conversation `peer` has with `other` ("self", or an account): its id and the other person's id. */
async function conversation(peer, other) {
  const me = current.accounts[peer.account];
  const them = other === "self" || accountName(other) === peer.account ? me : current.accounts[accountName(other)];
  const dm = await peer.call("openDM", { userId: them.userId });
  return { dmChannelId: dm.id, otherUserId: them.userId };
}

async function stopPeers() {
  for (const peer of current?.peers.values() ?? []) peer.stop();
}

async function setup() {
  await stopPeers();
  run += 1;
  const tag = run === 1 ? "" : `-${run}`;
  const accounts = {};
  for (const name of ["tim", "maya"]) {
    const username = `${name}${tag}`;
    const password = PASSWORDS[name];
    const problem = passwords.passwordProblem(password, username);
    if (problem) throw new Failure(500, `${name}'s password breaks the rules: ${problem}`);
    secrets.add(password);
    accounts[name] = { name, username, password };
  }
  // A computer each, at an address of its own.
  const octet = ((run - 1) % 250) + 1;
  const peers = new Map([
    ["tim-desktop", new Peer("tim-desktop", "tim", `10.82.${octet}.11`, "Tim's desktop")],
    ["maya-desktop", new Peer("maya-desktop", "maya", `10.82.${octet}.12`, "Maya's desktop")],
  ]);
  current = { accounts, peers, dmChannelId: null, answer: null };
  await Promise.all([...peers.values()].map((p) => p.start()));
  await Promise.all([...peers.values()].map(async (p) => {
    const a = accounts[p.account];
    const who = await p.call("useCode", { code: await newCode("codes"), purpose: { kind: "invite" }, username: a.username, password: a.password });
    if (who.mode !== "ready") throw new Failure(500, `${p.name} joined but its DM keys are ${who.mode}`);
    if (who.username !== a.username) throw new Failure(500, `${p.name} joined as ${who.username}, not ${a.username}`);
    Object.assign(a, { userId: who.userId, email: who.email });
  }));
  const { tim, maya } = accounts;
  const phone = await call(server, "POST", "/api/auth/test-signup", { email: tim.email, username: tim.username });
  if (phone.user.id !== tim.userId) throw new Failure(500, "the phone's test sign-up isn't the account tim-desktop signed in to");
  tim.token = phone.token;
  const mayaDesktop = peers.get("maya-desktop");
  const { dmChannelId } = await conversation(mayaDesktop, "tim");
  const hello = "hello from the desktop";
  texts.add(hello);
  await mayaDesktop.call("send", { dmChannelId, otherUserId: tim.userId, text: hello });
  current.dmChannelId = dmChannelId;
  current.answer = {
    tim: { userId: tim.userId, username: tim.username, email: tim.email, password: tim.password, token: tim.token },
    maya: { userId: maya.userId, username: maya.username },
    dmChannelId,
  };
  log("set up", JSON.stringify(current.answer));
  return current.answer;
}

// ---- flux.db ----

function database(readOnly) {
  if (!dbPath) throw new Failure(500, "FLUX_DB isn't set");
  const db = new DatabaseSync(dbPath, { readOnly });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** A time as the server writes one (chrono's to_rfc3339): in UTC, with "+00:00". */
const serverNow = () => new Date().toISOString().replace("Z", "000+00:00");

function pickMessage(db, dmChannelId, messageId, v2Only) {
  const row = messageId
    ? db.prepare("SELECT * FROM dm_messages WHERE id = ? AND dm_channel_id = ?").get(messageId, dmChannelId)
    : db.prepare(`SELECT * FROM dm_messages WHERE dm_channel_id = ?${v2Only ? " AND ciphertext LIKE 'v2:%'" : ""} ORDER BY created_at DESC LIMIT 1`).get(dmChannelId);
  if (!row) throw new Failure(404, `no ${v2Only ? "v2 " : ""}message to forge from in ${dmChannelId}`);
  return row;
}

async function forge({ kind, dmChannelId, messageId }) {
  dmChannelId ??= current?.dmChannelId;
  if (kind === "wrong-key") {
    const maya = peerNamed("maya-desktop");
    const { otherUserId } = await conversation(maya, "tim");
    const text = "forged: sealed with a key that isn't maya's";
    texts.add(text);
    return maya.call("forgeWrongKey", { dmChannelId, otherUserId, text });
  }
  const db = database(false);
  try {
    if (kind === "tampered") {
      const row = pickMessage(db, dmChannelId, messageId, false);
      const at = row.ciphertext.lastIndexOf(":") + 1;
      const body = Buffer.from(row.ciphertext.slice(at), "base64");
      // A byte past the IV: the ciphertext's first, or the tag's for an empty text.
      body[Math.min(12, body.length - 1)] ^= 0x01;
      db.prepare("UPDATE dm_messages SET ciphertext = ? WHERE id = ?").run(row.ciphertext.slice(0, at) + body.toString("base64"), row.id);
      return { id: row.id };
    }
    if (kind === "copy") {
      const row = pickMessage(db, dmChannelId, messageId, true);
      const id = randomUUID();
      db.prepare("INSERT INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at, from_old_app) VALUES (?, ?, ?, ?, ?, ?, 0)")
        .run(id, row.dm_channel_id, row.sender_id, row.ciphertext, row.mls_epoch, serverNow());
      return { id, of: row.id };
    }
  } finally {
    db.close();
  }
  throw new Failure(400, `no forgery ${kind} (wrong-key, tampered, copy)`);
}

/** The ways `text` could be written in a file. */
function formsOf(text) {
  const bytes = Buffer.from(text, "utf8");
  return { utf8: text, base64: bytes.toString("base64").replace(/=+$/, ""), base64url: bytes.toString("base64url") };
}

/** Which passwords and codes are in the database's files, wherever in them. */
function secretsInFiles() {
  const files = [dbPath, `${dbPath}-wal`].filter(existsSync).map((file) => readFileSync(file));
  return [...secrets].filter((secret) => files.some((file) => Object.values(formsOf(secret)).some((form) => file.includes(form))));
}

function scanDb() {
  const db = database(true);
  try {
    const tables = Object.fromEntries(["dm_messages", "dm_key_shares", "dm_key_backups"].map((t) => [t, db.prepare(`SELECT * FROM ${t}`).all()]));
    const found = [];
    for (const text of texts) {
      // Shorter ones turn up in any ciphertext by chance.
      if (Buffer.byteLength(text) < 8) continue;
      const forms = formsOf(text);
      for (const [table, rows] of Object.entries(tables)) {
        for (const row of rows) {
          for (const [column, value] of Object.entries(row)) {
            const cell = value === null ? "" : String(value);
            for (const [as, needle] of Object.entries(forms)) if (cell.includes(needle)) found.push({ text, table, column, as, rowId: row.id ?? null });
          }
        }
      }
    }
    const rows = tables.dm_messages.map((r) => ({ id: r.id, dmChannelId: r.dm_channel_id, senderId: r.sender_id, ciphertext: r.ciphertext }));
    return {
      rows, plaintextFound: found.length > 0, found, textsLookedFor: [...texts].filter((t) => Buffer.byteLength(t) >= 8).length,
      secretsFound: secretsInFiles(), secretsLookedFor: secrets.size,
    };
  } finally {
    db.close();
  }
}

// ---- The control API ----

function read(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
}

const routes = {
  "GET /health": async () => ({ ok: true }),
  "POST /setup": setup,
  "GET /setup": async () => current?.answer ?? null,
  "POST /token": async ({ peer }) => {
    const account = current.accounts[accountName(peer)];
    const signedIn = await call(server, "POST", "/api/auth/test-signup", { email: account.email, username: account.username });
    if (signedIn.user.id !== account.userId) throw new Failure(500, "test-signup made another user");
    return { token: signedIn.token };
  },
  "POST /send": async ({ from, to, text }) => {
    if (typeof text !== "string") throw new Failure(400, "text");
    const peer = peerNamed(from);
    texts.add(text);
    const { dmChannelId, otherUserId } = await conversation(peer, to);
    const { id } = await peer.call("send", { dmChannelId, otherUserId, text });
    return { id, dmChannelId };
  },
  "GET /messages": async (_, q) => {
    const peer = peerNamed(q.get("peer"));
    return peer.call("messages", await conversation(peer, q.get("with") ?? "self"));
  },
  "GET /delivered": async (_, q) => peerNamed(q.get("peer")).call("delivered"),
  "POST /change-password": async ({ peer: name, newPassword }) => {
    const peer = peerNamed(name);
    const account = current.accounts[peer.account];
    secrets.add(newPassword);
    const problem = await peer.call("changePassword", { current: account.password, next: newPassword });
    if (problem) throw new Failure(409, problem, "PasswordChange");
    account.password = newPassword;
    return { ok: true };
  },
  "POST /reset": async ({ peer: name, newPassword }) => {
    const account = current.accounts[accountName(name)];
    if (typeof newPassword !== "string") throw new Failure(400, "newPassword");
    secrets.add(newPassword);
    const code = await newCode(`members/${account.userId}/password-code`);
    const peer = current.peers.get(name);
    let epoch;
    if (peer) {
      const who = await peer.call("useCode", { code, purpose: { kind: "reset", username: account.username }, username: "", password: newPassword });
      epoch = who.epoch;
    } else {
      const salt = passwords.newSalt();
      const kdf = { ...passwords.ISSUED_KDF };
      const { authKey } = await passwords.derivePasswordKeys(newPassword, salt, kdf);
      epoch = (await call(server, "POST", "/api/auth/code/reset", { code, salt, kdf, authKey })).vault.epoch;
    }
    account.password = newPassword;
    return { epoch };
  },
  "POST /enter-password": async ({ peer: name, password }) => {
    const problem = await peerNamed(name).call("enterPassword", { password });
    if (problem) throw new Failure(409, problem, "EnterPassword");
    return { ok: true };
  },
  "POST /sign-in": async ({ peer: name, password }) => {
    const peer = peerNamed(name);
    const account = current.accounts[peer.account];
    return peer.call("signIn", { login: account.username, password: password ?? account.password });
  },
  "POST /reconnect": async ({ peer }) => peerNamed(peer).call("reconnect"),
  "GET /safety-code": async (_, q) => {
    const peer = peerNamed(q.get("peer"));
    const code = await peer.call("safetyCode", { userId: current.accounts[accountName(q.get("with"))].userId });
    if (!code) throw new Failure(409, "no safety code: no key here, or none of theirs", "NoCode");
    return code;
  },
  "POST /accept": async ({ peer, of, verified, keyId }) => {
    const p = peerNamed(peer);
    return p.call("accept", { userId: current.accounts[accountName(of)].userId, keyId, verified });
  },
  "GET /state": async (_, q) => peerNamed(q.get("peer")).call("state"),
  "GET /devices": async (_, q) => peerNamed(q.get("peer")).call("devices"),
  "POST /forge": forge,
  "GET /db": async () => scanDb(),
  "POST /texts": async ({ text }) => {
    if (typeof text !== "string") throw new Failure(400, "text");
    texts.add(text);
    return { ok: true };
  },
};

const http = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const json = (value, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const key = `${req.method} ${url.pathname}`;
  try {
    if (key === "POST /quit") {
      json({});
      return quit();
    }
    const route = routes[key];
    if (!route) return json({ error: "not found" }, 404);
    const text = req.method === "POST" ? await read(req) : "";
    const body = text ? JSON.parse(text) : {};
    if (key !== "GET /health" && key !== "GET /state") log(key, url.search, text.slice(0, 200));
    const value = await route(body, url.searchParams);
    json(value);
  } catch (e) {
    const status = e instanceof Failure ? e.status : 500;
    log(key, "failed:", status, e instanceof Error ? e.message : e);
    json({ error: e instanceof Error ? e.message : String(e), ...(e?.kind && { kind: e.kind }) }, status);
  }
});

function quit() {
  void stopPeers();
  http.close();
  setTimeout(() => process.exit(0), 300);
}
process.on("SIGTERM", quit);
process.on("SIGINT", quit);

http.listen(port, "127.0.0.1", () => log(`harness on http://127.0.0.1:${port}, flux-server ${server}`));
