// A stand-in for athion.me, for the iPhone app's end-to-end runs. Never point a real server at it.
//
// Sign-in in the browser: the routes Flux's server calls (/api/auth/ide/initiate, poll, me) and the
// page the app opens (/auth/ide-login). Every code is approved as soon as its page opens, as the
// person tapping Continue would, for the identity in ATHION_EMAIL and ATHION_NAME.
//
// The Athion password (docs/E2EE.md, "The password"): Athion's /api/auth/flux/{route}, which Flux's
// server relays the password's routes to (crates/server/src/routes/auth/password.rs), answered as
// the Rust fake answers them (crates/server/tests/common/athion.rs): prelogin, login, confirm,
// vault, vault-replace, password, first-password, vault-status. Only for a request with Flux's app
// secret (ATHION_APP_SECRET; without it, none is answered). A key check that doesn't name the Flux
// session is refused, as is a password set through Flux that sends a vault or athion.me's key. A
// request with a field named `password` (or `...Password`) is recorded as a leak: the Flux server
// must never send Athion a password.
//
// Its accounts come from the test harness (ios/scripts/dm-interop/harness.mjs), on routes of its own:
//   POST /admin/accounts {email, username, password, displayName?}
//        a new account: its authKey derived from the password with the desktop's own
//        src/lib/password/derive.ts (Argon2id in hash-wasm, at the issued cost, a random salt), so
//        an app that derives from the same password signs in. {id, email, username, salt, kdf}
//   POST /admin/reset-by-email {email, newPassword}
//        a reset by email, as Athion does one (the Rust fake's reset_by_email): the new password's
//        key (a new salt), the vault dropped, the epoch up by one. {epoch}
//   GET  /admin/accounts?email=   the account as kept here (its vault, epoch, salt)
//   GET  /admin/leaks             what gave a password away so far: {leaks}
// The derivation bundles src/ with esbuild on first use (FLUX_NODE_MODULES, default the repo's).
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const port = Number(process.env.PORT ?? 5251);
const appSecret = process.env.ATHION_APP_SECRET || null;
const identity = {
  email: process.env.ATHION_EMAIL ?? "noah@athion.test",
  displayName: process.env.ATHION_NAME ?? "noah",
};
const codes = new Map(); // code -> { approved, expires }
const tokens = new Map(); // token -> identity

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readText(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}

async function readJson(req) {
  try {
    return JSON.parse((await readText(req)) || "{}");
  } catch {
    return {};
  }
}

// ---- The Athion password ----

const ISSUED_KDF = { alg: "argon2id", m: 131072, t: 3, p: 1 };
const accounts = [];
const leaks = [];

let derive = null;
/** src/lib/password/derive.ts, bundled once. */
function desktopDerive() {
  derive ??= (async () => {
    const { bundle } = await import("./dm-interop/bundle.mjs");
    const scratch = mkdtempSync(join(tmpdir(), "fake-athion-"));
    try {
      const out = join(scratch, "derive.mjs");
      await bundle({ contents: `export { derivePasswordKeys, newSalt, ISSUED_KDF } from "@/lib/password/derive.js";`, outfile: out });
      return await import(pathToFileURL(out).href);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  })();
  return derive;
}

/** An account's Flux key from its password: the desktop's own derivation, a new salt, the issued cost. */
async function keyFor(password) {
  const d = await desktopDerive();
  const salt = d.newSalt();
  const { authKey } = await d.derivePasswordKeys(password, salt, d.ISSUED_KDF);
  return { authKey, salt, kdf: { ...d.ISSUED_KDF } };
}

/** A login as every client and Athion compare them: trimmed as JavaScript trims, lowercased. */
const normalizeLogin = (login) => String(login ?? "").trim().toLowerCase();
const byLogin = (login) => {
  const l = normalizeLogin(login);
  return accounts.find((a) => a.email === l || a.username.toLowerCase() === l);
};
const byEmail = (email) => accounts.find((a) => a.email === String(email ?? "").trim().toLowerCase());
const is43 = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
const vaultOf = (a) => ({ dmVault: a.dmVault, epoch: a.epoch });
const refuse = (status, reason) => [status, { error: "refused", reason }];
const refuseAt = (reason, epoch) => [409, { error: "refused", reason, epoch }];
const hex = (text) => createHash("sha256").update(text).digest("hex");

/** Field names that are (or hold) a password: `password`, `oldPassword`... but not `passwordToken`. */
function passwordFields(value, at, found) {
  if (Array.isArray(value)) value.forEach((v) => passwordFields(v, at, found));
  else if (value && typeof value === "object") {
    for (const [name, inner] of Object.entries(value)) {
      if (name.toLowerCase().endsWith("password")) found.push(`${at}.${name}`);
      passwordFields(inner, `${at}.${name}`, found);
    }
  }
}

/** Athion's answer to `route`, as the Rust fake's Shared::answer. */
function answer(route, body) {
  const ok = (value) => [200, value];
  const invalid = () => refuse(401, "invalid");
  if (["confirm", "vault", "vault-replace", "password"].includes(route) && !is43(body.session)) {
    return [400, { error: "A key check names its Flux session" }];
  }
  // A sealed computer is named by its device, and only a sealed one; `proven` and `sealed` are
  // only ever true.
  const deviceOk = body.device === undefined ? body.sealed !== true : is43(body.device) && body.sealed === true;
  const flagsOk = ["proven", "sealed"].every((flag) => body[flag] === undefined || body[flag] === true);
  if (!deviceOk || !flagsOk) return [400, { error: "Not a session as Flux names one" }];
  const keyed = (a, field = "authKey") => a && a.authKey !== null && a.authKey === body[field];
  switch (route) {
    case "prelogin": {
      const a = byLogin(body.login);
      if (a) return ok({ salt: a.salt, kdf: a.kdf });
      // Unknown: a salt made from the login, so the answer doesn't say there is none.
      const salt = createHash("sha256").update(`unknown:${normalizeLogin(body.login)}`).digest().subarray(0, 16).toString("base64url");
      return ok({ salt, kdf: ISSUED_KDF });
    }
    case "login": {
      const a = byLogin(body.login);
      if (!a || a.authKey === null) return refuse(409, "upgrade");
      if (a.authKey !== body.authKey) return invalid();
      return ok({ member: { id: a.id, email: a.email, displayName: a.displayName, username: a.username }, vault: vaultOf(a) });
    }
    case "confirm": {
      const a = byEmail(body.email);
      return keyed(a) ? ok({ vault: vaultOf(a) }) : invalid();
    }
    case "vault": {
      const a = byEmail(body.email);
      if (!keyed(a)) return invalid();
      if (body.epoch !== a.epoch) return refuseAt("epoch", a.epoch);
      if (a.dmVault !== null) return refuseAt("exists", a.epoch);
      a.dmVault = body.dmVault ?? null;
      return ok({ epoch: a.epoch });
    }
    // A compare-and-swap on the vault: the epoch stays.
    case "vault-replace": {
      const a = byEmail(body.email);
      if (!keyed(a)) return invalid();
      if (a.dmVault === null || a.dmVault !== body.current) return refuseAt("changed", a.epoch);
      a.dmVault = body.dmVault ?? null;
      return ok({ epoch: a.epoch });
    }
    // Flux's verifier from the new key, athion.me's cleared; the vault dropped, the epoch up by one.
    case "password": {
      const a = byEmail(body.email);
      if (!keyed(a, "oldAuthKey")) return invalid();
      if (body.dmVault !== undefined || body.webKeyHash !== undefined) return [400, { error: "Not a password change" }];
      Object.assign(a, { authKey: body.authKey ?? null, webKeyHash: null, salt: body.salt ?? "", kdf: body.kdf, dmVault: null, epoch: a.epoch + 1 });
      return ok({ epoch: a.epoch });
    }
    // The credential, whose SHA-256 is the commitment kept; once.
    case "first-password": {
      const commitment = typeof body.passwordToken === "string" ? hex(body.passwordToken) : null;
      const a = accounts.find((x) => x.passwordToken && x.passwordToken === commitment && x.email === body.email);
      if (!a) return refuse(410, "invalid");
      if (a.authKey !== null) return refuse(409, "has_password");
      if (body.webKeyHash !== undefined) return [400, { error: "Not from Flux" }];
      Object.assign(a, { passwordToken: null, authKey: body.authKey ?? null, webKeyHash: null, salt: body.salt ?? "", kdf: body.kdf });
      return ok({ member: { id: a.id, email: a.email, displayName: a.displayName, username: a.username } });
    }
    // An email it doesn't know looks like an account with no vault yet.
    case "vault-status": {
      const a = byEmail(body.email);
      return ok(a ? { epoch: a.epoch, vault: a.dmVault !== null } : { epoch: 0, vault: false });
    }
    default:
      return [404, { error: "not found" }];
  }
}

async function fluxRoute(req, res, route) {
  const text = await readText(req);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const found = [];
  passwordFields(body, route, found);
  leaks.push(...found);
  if (!appSecret || req.headers.authorization !== `Bearer ${appSecret}`) {
    return json(res, 401, { error: "Only the app's own server can ask." });
  }
  const [status, value] = answer(route, body && typeof body === "object" ? body : {});
  json(res, status, value);
}

async function adminRoute(req, res, url) {
  if (req.method === "POST" && url.pathname === "/admin/accounts") {
    const { email, username, password, displayName } = await readJson(req);
    if (typeof email !== "string" || typeof username !== "string" || typeof password !== "string") {
      return json(res, 400, { error: "email, username and password" });
    }
    const normalized = email.trim().toLowerCase();
    if (byEmail(normalized)) return json(res, 409, { error: "an account has that email" });
    const key = await keyFor(password);
    const account = {
      id: `athion-${randomBytes(6).toString("hex")}`, email: normalized, username, displayName: displayName ?? username,
      ...key, dmVault: null, epoch: 0, passwordToken: null, webKeyHash: "set",
    };
    accounts.push(account);
    return json(res, 200, { id: account.id, email: account.email, username, salt: account.salt, kdf: account.kdf });
  }
  if (req.method === "POST" && url.pathname === "/admin/reset-by-email") {
    const { email, newPassword } = await readJson(req);
    const account = byEmail(email);
    if (!account || typeof newPassword !== "string") return json(res, 404, { error: "no such account" });
    Object.assign(account, await keyFor(newPassword), { dmVault: null, epoch: account.epoch + 1 });
    return json(res, 200, { epoch: account.epoch });
  }
  if (req.method === "GET" && url.pathname === "/admin/accounts") {
    const account = byEmail(url.searchParams.get("email"));
    return account ? json(res, 200, { ...account, authKey: undefined }) : json(res, 404, { error: "no such account" });
  }
  if (req.method === "GET" && url.pathname === "/admin/leaks") return json(res, 200, { leaks });
  json(res, 404, { error: "not found" });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  console.log(new Date().toISOString(), req.method, url.pathname);
  try {
    const flux = url.pathname.match(/^\/api\/auth\/flux\/([a-z-]+)$/);
    if (req.method === "POST" && flux) return await fluxRoute(req, res, flux[1]);
    if (url.pathname.startsWith("/admin/")) return await adminRoute(req, res, url);
  } catch (e) {
    console.log("error:", e);
    return json(res, 500, { error: String(e) });
  }

  if (req.method === "POST" && url.pathname === "/api/auth/ide/initiate") {
    const code = randomBytes(32).toString("hex");
    const expires = Date.now() + 10 * 60_000;
    codes.set(code, { approved: false, expires });
    return json(res, 200, { code, expiresAt: new Date(expires).toISOString() });
  }

  if (req.method === "POST" && url.pathname === "/api/auth/ide/poll") {
    const { code } = await readJson(req);
    const entry = codes.get(code);
    if (!entry || entry.expires < Date.now()) return json(res, 200, { status: "expired" });
    if (!entry.approved) return json(res, 200, { status: "pending" });
    // Single use, as Athion's are.
    codes.delete(code);
    const token = randomBytes(32).toString("hex");
    tokens.set(token, identity);
    return json(res, 200, { status: "complete", token });
  }

  if (req.method === "GET" && url.pathname === "/api/auth/ide/me") {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const who = tokens.get(token);
    return who ? json(res, 200, who) : json(res, 401, { error: "invalid token" });
  }

  if (req.method === "GET" && url.pathname === "/auth/ide-login") {
    const entry = codes.get(url.searchParams.get("code") ?? "");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (!entry) return res.end("<h1>Link expired</h1>");
    entry.approved = true;
    return res.end(
      "<!doctype html><meta name=viewport content='width=device-width'><title>Sign in</title>" +
        "<h1>Continue to Flux</h1><p id=done>You're signed in to Flux. You can close this tab and go back to the app.</p>",
    );
  }

  json(res, 404, { error: "not found" });
});

server.listen(port, "127.0.0.1", () => console.log(`fake Athion on http://127.0.0.1:${port} as ${identity.email}`));
