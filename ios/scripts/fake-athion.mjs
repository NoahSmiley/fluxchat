// A stand-in for athion.me's sign-in, for the iPhone app's end-to-end runs: the routes Flux's
// server calls (/api/auth/ide/initiate, poll, me) and the page the app opens (/auth/ide-login).
// Every code is approved as soon as its page opens, as the person tapping Continue would, for
// the identity in ATHION_EMAIL and ATHION_NAME. Never point a real server at it.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const port = Number(process.env.PORT ?? 5251);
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

async function readJson(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  try {
    return JSON.parse(text || "{}");
  } catch {
    return {};
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  console.log(new Date().toISOString(), req.method, url.pathname);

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
