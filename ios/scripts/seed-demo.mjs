// Fills a fresh dev stack (ios/scripts/devstack.sh) with a conversation that shows every kind of
// message the app draws, for looking at it: formatting, links, mentions, a reply, a spoiler, code,
// lists, quotes, reactions, an edit. Prints noah's session token for `-FluxDevToken`.
//
//   node ios/scripts/seed-demo.mjs [http://127.0.0.1:5250]
const base = process.argv[2] ?? "http://127.0.0.1:5250";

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

const signIn = (username) => call("POST", "/auth/test-signup", null, { email: `${username}@flux.local`, username });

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

const maya = await signIn("maya");
const tim = await signIn("tim");
const noah = await signIn("noah");
const [server] = await call("GET", "/servers", maya.token);
const channels = await call("GET", `/servers/${server.id}/channels`, maya.token);
const general = channels.find((c) => c.name === "general");
const projects = await call("POST", `/servers/${server.id}/channels`, maya.token, { name: "projects", type: "category" });
await call("POST", `/servers/${server.id}/channels`, maya.token, { name: "builds", type: "text", parentId: projects.id });
await call("POST", `/servers/${server.id}/channels`, maya.token, { name: "links", type: "text" });

const people = { maya: socket(maya.token), tim: socket(tim.token), noah: socket(noah.token) };
await Promise.all(Object.values(people).map((p) => p.opened));
for (const p of Object.values(people)) p.send({ type: "join_channel", channelId: general.id });
await pause(200);

async function say(who, content) {
  const before = people[who].messages.length;
  people[who].send({ type: "send_message", channelId: general.id, content });
  for (let i = 0; i < 50 && people[who].messages.length === before; i++) await pause(20);
  return people[who].messages.at(-1);
}

await say("maya", "# Release notes\nThe new build is **out**, with *quieter* calls and __one__ noise model. ~~Two~~ is gone.");
await say("maya", "- Faster joins\n- Calls stay encrypted\n  - even on the phone\n1. Update\n2. Restart");
const question = await say("tim", "Is it on https://flux.athion.me yet? The notes are [here](https://github.com/NoahSmiley/fluxchat).");
await say("noah", "> @tim: Is it on https://flux.athion.me yet?\nYes, since this morning.");
await say("maya", "@noah can you check the `voice_join` path?\n```rust\nfn join(room: &Room) -> Result<()> {\n    room.connect()?;\n    Ok(())\n}\n```");
await say("tim", "> quoting the docs\n> one line at a time\nand the ending is ||the butler did it||");
await say("tim", "🔥🔥");
const edited = await say("maya", "Standup at 10:30");
people.maya.send({ type: "edit_message", messageId: edited.id, content: "Standup at 10:45" });
people.tim.send({ type: "add_reaction", messageId: question.id, emoji: "👍" });
people.noah.send({ type: "add_reaction", messageId: question.id, emoji: "👍" });
people.maya.send({ type: "add_reaction", messageId: edited.id, emoji: "🙏" });
people.maya.send({ type: "update_status", status: "idle" });
await pause(300);
for (const p of Object.values(people)) p.ws.close();
console.log(noah.token);
