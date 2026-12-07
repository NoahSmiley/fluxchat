// Records what a real Flux server sends, for the iPhone app's decoding tests: REST answers and one
// gateway frame of each type, from two people using a fresh dev stack (ios/scripts/devstack.sh).
// Run it against an empty database; it makes the community's first user.
//
//   node ios/scripts/record-fixtures.mjs [http://127.0.0.1:5250]
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const base = process.argv[2] ?? "http://127.0.0.1:5250";
const out = join(dirname(fileURLToPath(import.meta.url)), "../FluxKit/Tests/FluxKitTests/Fixtures");
mkdirSync(join(out, "rest"), { recursive: true });
mkdirSync(join(out, "gateway"), { recursive: true });

const save = (path, value) => writeFileSync(join(out, path), JSON.stringify(value, null, 2) + "\n");

async function call(method, path, token, body) {
  const res = await fetch(base + "/api" + path, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function signIn(username) {
  return call("POST", "/auth/test-signup", null, { email: `${username}@flux.local`, username });
}

/** A gateway socket that keeps every frame, and can wait for one of a type. */
function connect(token) {
  const frames = [];
  const waiters = [];
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/gateway?token=${token}`);
  ws.onmessage = (e) => {
    const event = JSON.parse(e.data);
    frames.push(event);
    for (const w of [...waiters]) {
      if (w.test(event)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(event);
      }
    }
  };
  const next = (type, test = () => true) =>
    new Promise((resolve, reject) => {
      const found = frames.find((f) => f.type === type && test(f));
      if (found) return resolve(found);
      const timer = setTimeout(() => reject(new Error(`no ${type} frame`)), 5000);
      waiters.push({ test: (f) => f.type === type && test(f), resolve: (f) => (clearTimeout(timer), resolve(f)) });
    });
  const opened = new Promise((resolve) => (ws.onopen = resolve));
  return { ws, frames, next, opened, send: (event) => ws.send(JSON.stringify(event)) };
}

const maya = await signIn("maya");
const tim = await signIn("tim");
save("rest/test-signup.json", maya);
save("rest/get-session.json", await call("GET", "/auth/get-session", maya.token));

const [server] = await call("GET", "/servers", maya.token);
save("rest/servers.json", [server]);
const general = (await call("GET", `/servers/${server.id}/channels`, maya.token)).find((c) => c.name === "general");
const projects = await call("POST", `/servers/${server.id}/channels`, maya.token, { name: "projects", type: "category" });
await call("POST", `/servers/${server.id}/channels`, maya.token, { name: "builds", type: "text", parentId: projects.id });
await call("POST", `/servers/${server.id}/channels`, maya.token, { name: "Room 1", type: "voice", isRoom: true });
save("rest/channels.json", await call("GET", `/servers/${server.id}/channels`, maya.token));
save("rest/members.json", await call("GET", `/servers/${server.id}/members`, maya.token));
save("rest/emoji-favorites.json", await call("GET", "/me/emoji-favorites", maya.token));
save("rest/emojis.json", await call("GET", `/servers/${server.id}/emojis`, maya.token));

const a = connect(maya.token);
const b = connect(tim.token);
await Promise.all([a.opened, b.opened]);
save("gateway/presence.json", await b.next("presence"));
for (const s of [a, b]) s.send({ type: "join_channel", channelId: general.id });
await new Promise((r) => setTimeout(r, 300));

a.send({ type: "send_message", channelId: general.id, content: "First light on the new build" });
const first = await b.next("message", (f) => f.message.content.startsWith("First light"));
save("gateway/message.json", first);

b.send({ type: "add_reaction", messageId: first.message.id, emoji: "👍" });
save("gateway/reaction_add.json", await a.next("reaction_add"));
a.send({ type: "add_reaction", messageId: first.message.id, emoji: "🔥" });
await b.next("reaction_add", (f) => f.emoji === "🔥");
b.send({ type: "typing_start", channelId: general.id });
save("gateway/typing.json", await a.next("typing"));

a.send({ type: "edit_message", messageId: first.message.id, content: "First light on the new build, edited" });
save("gateway/message_edit.json", await b.next("message_edit"));

// A photo: uploaded over REST, then sent with the message.
const png = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000002000000010806000000f478d4fa0000000d49444154789c63f8cfc0f01f0005000201e2a3e3620000000049454e44ae426082",
  "hex",
);
const form = new FormData();
form.append("file", new Blob([png], { type: "image/png" }), "pixel.png");
const upload = await (await fetch(`${base}/api/upload`, { method: "POST", headers: { authorization: `Bearer ${maya.token}` }, body: form })).json();
save("rest/upload.json", upload);
a.send({ type: "send_message", channelId: general.id, content: "With a picture", attachmentIds: [upload.id] });
save("gateway/message-with-attachment.json", await b.next("message", (f) => f.message.content === "With a picture"));

a.send({ type: "send_message", channelId: general.id, content: "This one goes away" });
const doomed = await b.next("message", (f) => f.message.content === "This one goes away");
a.send({ type: "delete_message", messageId: doomed.message.id });
save("gateway/message_delete.json", await b.next("message_delete"));

b.send({ type: "remove_reaction", messageId: first.message.id, emoji: "👍" });
save("gateway/reaction_remove.json", await a.next("reaction_remove"));

const lounge = await call("POST", `/servers/${server.id}/channels`, maya.token, { name: "lounge", type: "text" });
save("gateway/room_created.json", await b.next("room_created", (f) => f.channel.id === lounge.id));
await call("PATCH", `/servers/${server.id}/channels/${lounge.id}`, maya.token, { name: "lounge-2" });
save("gateway/channel_update.json", await b.next("channel_update"));
await call("DELETE", `/servers/${server.id}/channels/${lounge.id}`, maya.token);
save("gateway/room_deleted.json", await b.next("room_deleted"));

// Over the server's 8,000-byte limit.
a.send({ type: "send_message", channelId: general.id, content: "x".repeat(9000) });
save("gateway/error.json", await a.next("error"));

b.send({ type: "update_status", status: "dnd" });
save("gateway/presence-dnd.json", await a.next("presence", (f) => f.status === "dnd"));

save("rest/messages.json", await call("GET", `/channels/${general.id}/messages`, tim.token));

a.ws.close();
b.ws.close();
console.log(`recorded into ${out}`);
