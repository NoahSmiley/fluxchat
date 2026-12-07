// A stand-in for Apple's push service, for the iPhone app's end-to-end runs: flux-server sends to
// it (APNS_ORIGIN) as it would to api.sandbox.push.apple.com, over HTTP/2 without TLS. It checks
// each request as Apple does (the path, the topic, the push type, a provider token signed with the
// team's key), records it in PUSH_LOG as a line of JSON, and hands the payload to the simulator in
// FLUX_SIMULATOR with `xcrun simctl push`, so the app's notification extension runs on it as on a
// phone. Every test is silent, so a payload's sound is left out on the way.
//
// A device token starting "dead" is answered 410 Unregistered, as Apple answers for an app that
// was removed: the server must then forget it. Never point a real server at this.
import { createServer } from "node:http2";
import { createPublicKey, verify } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = Number(process.env.PORT ?? 5252);
const topic = process.env.APNS_TOPIC ?? "me.athion.flux";
const teamId = process.env.APNS_TEAM_ID ?? "8656625Z2P";
const keyId = process.env.APNS_KEY_ID ?? "FAKEKEY123";
const publicKey = createPublicKey(readFileSync(process.env.APNS_PUBLIC_KEY));
const log = process.env.PUSH_LOG;
const simulator = process.env.FLUX_SIMULATOR;

const b64url = (text) => Buffer.from(text, "base64url");

/** The provider token's claims if it is an ES256 JWT for the team's key; else why not. */
function checkToken(authorization) {
  const jwt = /^bearer /i.test(authorization ?? "") ? authorization.slice(7) : undefined;
  const parts = jwt?.split(".") ?? [];
  if (parts.length !== 3) return { refused: "MissingProviderToken" };
  const header = JSON.parse(b64url(parts[0]));
  const claims = JSON.parse(b64url(parts[1]));
  if (header.alg !== "ES256" || header.kid !== keyId || claims.iss !== teamId) return { refused: "InvalidProviderToken" };
  const signed = verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, b64url(parts[2]));
  return signed ? { claims } : { refused: "InvalidProviderToken" };
}

/** Into the simulator, as the phone would get it from Apple. */
function relay(payload) {
  if (!simulator) return;
  const quiet = structuredClone(payload);
  delete quiet.aps?.sound;
  const dir = mkdtempSync(join(tmpdir(), "flux-push-"));
  const file = join(dir, "push.json");
  writeFileSync(file, JSON.stringify(quiet));
  execFile("xcrun", ["simctl", "push", simulator, topic, file], (error, _out, stderr) => {
    if (error) console.error("simctl push failed:", stderr || error.message);
    rmSync(dir, { recursive: true, force: true });
  });
}

const server = createServer();
server.on("stream", (stream, headers) => {
  let body = "";
  stream.on("data", (chunk) => (body += chunk));
  stream.on("end", () => {
    const answer = (status, reason) => {
      stream.respond({ ":status": status, "apns-id": crypto.randomUUID(), "content-type": "application/json" });
      stream.end(reason ? JSON.stringify({ reason }) : "");
    };
    const device = /^\/3\/device\/([0-9a-f]{64,200})$/.exec(headers[":path"] ?? "")?.[1];
    if (headers[":method"] !== "POST" || !device) return answer(404, "BadPath");
    if (headers["apns-topic"] !== topic) return answer(400, "DeviceTokenNotForTopic");
    if (!["alert", "background"].includes(headers["apns-push-type"])) return answer(400, "InvalidPushType");
    const token = checkToken(headers.authorization);
    if (token.refused) return answer(403, token.refused);
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return answer(400, "PayloadEmpty");
    }
    const gone = device.startsWith("dead");
    const record = {
      at: new Date().toISOString(),
      device,
      pushType: headers["apns-push-type"],
      priority: headers["apns-priority"],
      payload,
      answered: gone ? 410 : 200,
    };
    console.log(JSON.stringify(record));
    if (log) appendFileSync(log, JSON.stringify(record) + "\n");
    if (gone) return answer(410, "Unregistered");
    relay(payload);
    answer(200);
  });
});
server.listen(port, "127.0.0.1", () => console.log(`fake APNs on http://127.0.0.1:${port}`));
