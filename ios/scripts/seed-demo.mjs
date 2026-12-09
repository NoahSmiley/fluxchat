// Fills a fresh dev stack (ios/scripts/devstack.sh) with a community to look at, the same one for
// the phone and the desktop: Noah (the owner) and six friends, channels under categories, a thread,
// rooms, and a conversation that shows every kind of message the apps draw (formatting, a mention
// of Noah, a reply, code, a photo, a poll, reactions, an edit). Prints Noah's session token for
// `-FluxDevToken` (the phone) or the desktop's `flux-session-token`.
//
//   node ios/scripts/seed-demo.mjs [http://127.0.0.1:5250] [--hold] [--no-rooms] [--photo <jpeg>]
//
// With --hold it stays connected afterwards, as the friends: online (Daddy idle, kernevski busy,
// evosity away), Reel, Barnezi and RayRayD in the Lounge and kernevski in Zomboid, until stopped.
// With --no-rooms as well, they stay online but out of the rooms.
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const args = process.argv.slice(2);
const base = args.find((a) => a.startsWith("http")) ?? "http://127.0.0.1:5250";
const hold = args.includes("--hold");
const rooms = !args.includes("--no-rooms");
const photo = args.includes("--photo") ? args[args.indexOf("--photo") + 1] : null;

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

async function upload(token, path, type) {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(path)], { type }), basename(path));
  const res = await fetch(base + "/api/upload", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
  if (!res.ok) throw new Error(`upload: ${res.status} ${await res.text()}`);
  return res.json();
}

const signIn = (username) => call("POST", "/auth/test-signup", null, { email: `${username.toLowerCase()}@flux.local`, username });

function socket(token) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/gateway?token=${token}`);
  const opened = new Promise((resolve) => (ws.onopen = resolve));
  const messages = [];
  ws.onmessage = (e) => {
    const event = JSON.parse(e.data);
    if (event.type === "message") messages.push(event.message);
  };
  return { ws, opened, messages, send: (event) => ws.send(JSON.stringify(event)) };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Noah first: the community's first member owns it.
const cast = ["Noah", "Reel", "Barnezi", "RayRayD", "kernevski", "Daddy", "evosity"];
const tokens = {};
for (const name of cast) tokens[name] = (await signIn(name)).token;
const owner = tokens.Noah;
const [server] = await call("GET", "/servers", owner);
await call("PATCH", `/servers/${server.id}`, owner, { name: "Flux" }).catch(() => {});
const listed = await call("GET", `/servers/${server.id}/channels`, owner);
const general = listed.find((c) => c.name === "general");
const make = (body) => call("POST", `/servers/${server.id}/channels`, owner, body);
const clips = await make({ name: "clips", type: "text" });
const music = await make({ name: "music", type: "text" });
const games = await make({ name: "games", type: "category" });
const cs2 = await make({ name: "cs2", type: "text", parentId: games.id });
const zomboid = await make({ name: "zomboid", type: "text", parentId: games.id });
const minecraft = await make({ name: "minecraft", type: "text", parentId: games.id });
const homelab = await make({ name: "homelab", type: "category" });
const servers = await make({ name: "servers", type: "text", parentId: homelab.id });
const lounge = await call("POST", `/servers/${server.id}/channels`, tokens.Reel, { name: "Lounge", type: "voice", isRoom: true });
const zomboidRoom = await call("POST", `/servers/${server.id}/channels`, tokens.kernevski, { name: "Zomboid", type: "voice", isRoom: true });

const people = Object.fromEntries(cast.map((name) => [name, socket(tokens[name])]));
await Promise.all(Object.values(people).map((p) => p.opened));
const textChannels = [general, clips, music, cs2, zomboid, minecraft, servers];
for (const p of Object.values(people)) for (const c of textChannels) p.send({ type: "join_channel", channelId: c.id });
await pause(300);

async function say(who, channel, content, extra = {}) {
  const before = people[who].messages.length;
  people[who].send({ type: "send_message", channelId: channel.id, content, ...extra });
  for (let i = 0; i < 100 && people[who].messages.length === before; i++) await pause(20);
  await pause(40);
  return people[who].messages.at(-1);
}
const react = (who, message, emoji) => people[who].send({ type: "add_reaction", messageId: message.id, emoji });

// #general, read by Noah: what the phone opens on.
await say("Reel", general, "anyone up for zomboid tonight? server's been up since the wipe");
await say("Reel", general, "new map stack is **huge**, Louisville is finally in");
const wipe = await say("Barnezi", general, "I'm in after 9. what time is the wipe on Friday?");
await say("kernevski", general, "Friday 8 PM central. I'll post the mod list in #zomboid before then");
const reply = await say("RayRayD", general, `> @Barnezi: I'm in after 9. what time is the wipe on Friday?\n@Barnezi friday, he just said lol`);
await say("Daddy", general, "Did somebody change the wifi password again");
const noahAsk = await say("Daddy", general, "@Noah the TV upstairs can't find the network");
await say("Noah", general, "Nothing changed on the network. It's the TV, I'll reset it when I'm home");
await say("evosity", general, "lmao the TV again");
const photoMessage = photo
  ? await (async () => {
      const file = await upload(tokens.Barnezi, photo, "image/jpeg");
      return say("Barnezi", general, "drove past this on the way back, unreal", { attachmentIds: [file.id] });
    })()
  : null;
await say("Reel", general, "Server details for anyone new:\n- IP is in #servers\n- Password is the usual\n- Whitelist goes through `kernevski`");
const poll = await say("Noah", general, "Movie night this weekend?", {
  poll: { question: "Movie night this weekend?", answers: ["Friday", "Saturday", "Sunday"], multi: false, durationHours: 24 },
});
const plan = await say("kernevski", general, "ok mod list is final, 98 mods and 22 maps. ||Raven Creek is back||");
const edited = await say("RayRayD", general, "I'll bring the snacks");
people.RayRayD.send({ type: "edit_message", messageId: edited.id, content: "I'll bring the snacks and the good controller" });
await say("Noah", general, "Saturday works. I'll set up the projector in the basement");
react("Barnezi", plan, "🔥");
react("Reel", plan, "🔥");
react("Noah", plan, "🔥");
react("evosity", plan, "💀");
react("Barnezi", noahAsk, "😂");
react("evosity", noahAsk, "😂");
react("Reel", wipe, "👍");
if (photoMessage) {
  react("Reel", photoMessage, "😍");
  react("Noah", photoMessage, "😍");
  react("RayRayD", photoMessage, "😍");
}
for (const [who, answer] of [["Reel", 1], ["Barnezi", 1], ["Daddy", 0], ["evosity", 2]]) {
  people[who].send({ type: "poll_vote", messageId: poll.id, answers: [answer] });
}

// A thread from the mod list, with a few messages in it.
const thread = await call("POST", `/channels/${general.id}/threads`, tokens.kernevski, { messageId: plan.id, name: "Mod list for the wipe" });
for (const p of Object.values(people)) p.send({ type: "join_channel", channelId: thread.id });
await pause(200);
await say("kernevski", thread, "Full list is pinned in #zomboid, the big ones are Brita's, Arsenal and the new vehicle pack");
await say("Barnezi", thread, "is True Music back? the radio was half the fun");
await say("kernevski", thread, "yes, with the expanded tapes");
await say("Reel", thread, "perfect. I'll redo my base by the river then");

// Elsewhere: Noah read each channel up to an older message; what came after is new to him, with a
// mention waiting in #cs2.
const ack = async (channel, message) => call("POST", `/channels/${channel.id}/ack`, owner, { messageId: message.id });
await ack(clips, await say("Reel", clips, "clips from last night going here"));
await ack(cs2, await say("RayRayD", cs2, "new case opened, nothing good as usual"));
await ack(music, await say("Barnezi", music, "Lounge playlist is in the library now"));
await ack(servers, await say("Noah", servers, "Both servers moved to the new box"));
await ack(minecraft, await say("evosity", minecraft, "the nether hub is finished"));
await ack(zomboid, await say("kernevski", zomboid, "Mod list: Brita's, Arsenal, True Music, the vehicle pack. Full list pinned."));
await say("evosity", clips, "ace on ancient, no scope at the end https://youtu.be/dQw4w9WgXcQ");
await say("Reel", clips, "that last flick is disgusting");
await say("Barnezi", cs2, "premier tonight? we need a fifth");
await say("RayRayD", cs2, "@Noah you in? you're the fifth");
await say("Reel", music, "the new Floating Points album is great on the Lounge setup");
await say("kernevski", servers, "Zomboid: zomboid.athion.me:16261\nMinecraft: mc.athion.me");

// Noah has read #general and the thread up to here.
for (const channel of [general, thread]) {
  const page = await call("GET", `/channels/${channel.id}/messages`, owner);
  const newest = page.items.at(-1);
  if (newest) await call("POST", `/channels/${channel.id}/ack`, owner, { messageId: newest.id });
}
// Everything else read by the people who wrote it.
await pause(300);

if (!hold) {
  for (const p of Object.values(people)) p.ws.close();
  console.log(owner);
} else {
  // Noah's own socket goes (his apps connect themselves); the friends stay, some in rooms.
  people.Noah.ws.close();
  people.evosity.ws.close();
  people.Daddy.send({ type: "update_status", status: "idle" });
  people.kernevski.send({ type: "update_status", status: "dnd" });
  for (const [who, room] of rooms ? [["Reel", lounge], ["Barnezi", lounge], ["RayRayD", lounge], ["kernevski", zomboidRoom]] : []) {
    people[who].send({ type: "voice_state_update", channelId: room.id, action: "join", e2ee: 1 });
  }
  console.log(owner);
  // Pings keep the sockets open; the server closes ones that go quiet.
  setInterval(() => {
    for (const [name, p] of Object.entries(people)) if (name !== "Noah" && name !== "evosity") p.send({ type: "ping" });
  }, 20000);
}
