// The DM harness's own check, without the phone (ios/scripts/dmtest.sh check): the two desktop
// peers, through the control API the app's UI tests use (harness.mjs), send each other DMs and
// notes and read them back, compare safety codes, change a password (the other sees the key change,
// is held from sending until it accepts, then reads and is read), have their passwords reset with a
// code (elsewhere, and on the computer itself), enter the password, read forgeries as the desktop
// shows them (not as genuine), and the server's database holds none of what was said, nor any
// password or code. One line per check, then failures=N.
//
//   HARNESS=http://127.0.0.1:5392 FLUX_SERVER=http://127.0.0.1:5390 node check.mjs
const harness = process.env.HARNESS ?? "http://127.0.0.1:5392";
const server = process.env.FLUX_SERVER ?? "http://127.0.0.1:5390";

const FAILED = "[encrypted message - decryption failed]";
const COPIED = "[a copy of another message, so it isn't shown]";
let failures = 0;

function ok(passed, what, detail) {
  console.log(`${passed ? "ok  " : "FAIL"} ${what}${!passed && detail !== undefined ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  if (!passed) failures++;
  return passed;
}

async function call(base, method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let value = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    value = text;
  }
  return { status: res.status, value };
}
const get = (path) => call(harness, "GET", path);
const post = (path, body) => call(harness, "POST", path, body);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `read` until `test` holds of what it gives (up to `ms`); the last value. */
async function until(read, test, ms = 15_000, every = 250) {
  const end = Date.now() + ms;
  let value;
  for (;;) {
    value = await read();
    if (test(value) || Date.now() > end) return value;
    await sleep(every);
  }
}

const messages = async (peer, other) => (await get(`/messages?peer=${peer}&with=${other}`)).value;
const has = (list, senderId, text) => Array.isArray(list) && list.some((m) => m.senderId === senderId && m.text === text);
const readsAs = async (peer, other, senderId, text, ms) => has(await until(() => messages(peer, other), (l) => has(l, senderId, text), ms), senderId, text);
const state = async (peer) => (await get(`/state?peer=${peer}`)).value;
const code = async (peer, other) => (await get(`/safety-code?peer=${peer}&with=${other}`)).value;
const session = async (token) => (await call(server, "GET", "/api/auth/get-session", undefined, token)).value?.user?.id ?? null;
const CODE = /^\d{5}( \d{5}){5}$/;

async function send(from, to, text) {
  const { status, value } = await post("/send", { from, to, text });
  return { status, ...value };
}

async function main() {
  const { status, value: setup } = await post("/setup");
  if (!ok(status === 200 && !!setup?.tim?.userId && !!setup?.maya?.userId && !!setup?.dmChannelId, "POST /setup", setup)) return;
  const { tim, maya } = setup;
  ok((await session(tim.token)) === tim.userId, "the phone's token is a session of tim's account");
  const devices = (await get("/devices?peer=tim-desktop")).value;
  ok(Array.isArray(devices) && devices.length === 1 && devices[0].current && devices[0].name === "Tim's desktop" && devices[0].platform === "macOS",
    "tim's account has one computer, tim-desktop", devices);
  ok(await readsAs("tim-desktop", "maya", maya.userId, "hello from the desktop"), "tim-desktop reads maya-desktop's hello");
  const delivered = (await get("/delivered?peer=tim-desktop")).value;
  ok(has(delivered, maya.userId, "hello from the desktop"), "tim-desktop's gateway delivered it, decrypted", delivered);

  const toMaya = "Hi Maya, from Tim's desktop: naïve café, 日本語 🎉";
  ok((await send("tim-desktop", "maya", toMaya)).status === 200, "tim-desktop sends maya a DM");
  ok(await readsAs("maya-desktop", "tim", tim.userId, toMaya), "maya-desktop reads it");
  const toTim = "And back to you, Tim: line one\nline two";
  const toTimSend = await send("maya-desktop", "tim", toTim);
  ok(toTimSend.status === 200, "maya-desktop sends tim another");
  ok(await readsAs("tim-desktop", "maya", maya.userId, toTim), "tim-desktop reads it");

  const mayaNote = "Maya's note to herself: buy oat milk";
  const timNote = "Tim's note to himself, before the password changes";
  const notes = [await send("maya-desktop", "self", mayaNote), await send("tim-desktop", "self", timNote)];
  ok(notes.every((n) => n.status === 200) && notes[0].dmChannelId !== notes[1].dmChannelId, "each sends a note to themselves", notes);
  ok(await readsAs("maya-desktop", "self", maya.userId, mayaNote), "maya-desktop reads her note");
  ok(await readsAs("tim-desktop", "self", tim.userId, timNote), "tim-desktop reads his note");

  const before = { maya: await code("maya-desktop", "tim"), tim: await code("tim-desktop", "maya") };
  ok(CODE.test(before.maya?.code ?? "") && before.maya.code === before.tim?.code, "both peers show the same safety code", before);

  const db = (await get("/db")).value;
  ok(db?.rows?.length >= 5 && db.rows.every((r) => r.ciphertext.startsWith("v2:")), "the server stores every DM as v2", db?.rows?.map((r) => r.ciphertext.slice(0, 3)));
  ok(db?.plaintextFound === false, "nothing said is in flux.db", db?.found);

  // A password changed in Flux on a computer that has the keys: it rotates the account's key there.
  const timsNew = "copper meadow sails 9";
  const changed = await post("/change-password", { peer: "tim-desktop", newPassword: timsNew });
  ok(changed.status === 200, "tim-desktop changes tim's password", changed.value);
  const timState = await state("tim-desktop");
  ok(timState?.mode === "ready" && timState.sessionValid, "tim-desktop stays signed in and ready", timState);
  ok((await session(tim.token)) === null, "the phone's session ended with the password change");
  const notice = await until(() => state("maya-desktop"), (s) => s?.notices?.[tim.userId]?.kind === "changed");
  ok(notice?.notices?.[tim.userId]?.kind === "changed", "maya-desktop sees tim's key changed", notice?.notices);
  const after = { maya: await code("maya-desktop", "tim"), tim: await code("tim-desktop", "maya") };
  ok(after.maya?.code !== before.maya?.code, "maya's safety code for tim changed with his key");
  ok(CODE.test(after.maya?.code ?? "") && after.maya.code === after.tim?.code, "both peers show the same new safety code", after);
  ok(after.maya?.keyId === notice?.notices?.[tim.userId]?.contact?.keyId, "the code is for the key the notice shows");
  const held = await send("maya-desktop", "tim", "sent before accepting tim's new key");
  ok(held.status === 409 && held.kind === "SendHeld", "maya-desktop sends tim nothing until she accepts his new key", held);
  const accepted = await post("/accept", { peer: "maya-desktop", of: "tim", verified: true });
  ok(accepted.status === 200 && accepted.value?.accepted === true, "maya-desktop accepts it (the codes matched)", accepted.value);
  const settled = await state("maya-desktop");
  ok(!settled?.notices?.[tim.userId], "the notice is gone", settled?.notices);
  ok((await code("maya-desktop", "tim"))?.verified === true, "and her code for tim is marked compared");
  const afterAccept = "Accepted your new key, Tim";
  const acceptedSend = await send("maya-desktop", "tim", afterAccept);
  ok(acceptedSend.status === 200, "maya-desktop sends tim again");
  ok(await readsAs("tim-desktop", "maya", maya.userId, afterAccept), "tim-desktop reads it with his new key");
  const fromNewKey = "Sent with my new key";
  ok((await send("tim-desktop", "maya", fromNewKey)).status === 200, "tim-desktop sends with his new key");
  ok(await readsAs("maya-desktop", "tim", tim.userId, fromNewKey), "maya-desktop reads it");
  const timsView = await messages("tim-desktop", "maya");
  ok([toMaya, toTim, "hello from the desktop"].every((t) => timsView.some((m) => m.text === t)) && !timsView.some((m) => m.text.startsWith("[")),
    "tim-desktop still reads everything from before the rotation", timsView.map((m) => m.text));
  const noteAfter = "Tim's note after the rotation";
  ok((await send("tim-desktop", "self", noteAfter)).status === 200, "tim-desktop writes a note under the new key");
  const timNotes = await messages("tim-desktop", "self");
  ok(has(timNotes, tim.userId, timNote) && has(timNotes, tim.userId, noteAfter), "tim-desktop reads his notes from before and after", timNotes.map((m) => m.text));
  const token = await post("/token", { peer: "tim" });
  ok(token.status === 200 && (await session(token.value?.token)) === tim.userId, "POST /token makes a new session for tim");

  // Forgeries: stored by the server, shown by the desktop as what they are.
  const wrong = await post("/forge", { kind: "wrong-key", dmChannelId: setup.dmChannelId });
  ok(wrong.status === 200 && !!wrong.value?.id, "a message sealed with a key that isn't maya's is stored", wrong.value);
  const copy = await post("/forge", { kind: "copy", dmChannelId: setup.dmChannelId, messageId: toTimSend.id });
  ok(copy.status === 200 && copy.value?.of === toTimSend.id, "a copy of a stored message under a new id is stored", copy.value);
  const tampered = await post("/forge", { kind: "tampered", dmChannelId: setup.dmChannelId, messageId: acceptedSend.id });
  ok(tampered.status === 200 && tampered.value?.id === acceptedSend.id, "a stored message has a byte flipped", tampered.value);
  const forged = await messages("tim-desktop", "maya");
  const textOf = (id) => forged.find((m) => m.id === id)?.text;
  ok(textOf(wrong.value?.id) === FAILED, "tim-desktop doesn't show the wrong-key message", textOf(wrong.value?.id));
  ok(textOf(copy.value?.id) === COPIED, "tim-desktop shows the copy as a copy", textOf(copy.value?.id));
  ok(textOf(toTimSend.id) === toTim, "and the original as it was", textOf(toTimSend.id));
  ok(textOf(acceptedSend.id) === FAILED, "tim-desktop doesn't show the tampered message", textOf(acceptedSend.id));
  ok(textOf(wrong.value?.id) === FAILED && maya.userId === forged.find((m) => m.id === wrong.value?.id)?.senderId, "the forgeries are stored as maya's");
  ok(has(forged, tim.userId, toMaya) && has(forged, tim.userId, fromNewKey), "the other messages still read", forged.map((m) => m.text));

  // A password code used on a computer with none of her keys: maya-desktop's session ends at once; it
  // signs in again with the new password and rotates; tim sees her key change.
  const mayasNew = "juniper lighthouse 3 tides";
  const reset = await post("/reset", { peer: "maya", newPassword: mayasNew });
  ok(reset.status === 200 && reset.value?.epoch === 1, "maya's password is reset with a code, on another computer", reset.value);
  const ended = await until(() => state("maya-desktop"), (s) => s && !s.signedIn);
  ok(ended && !ended.signedIn && !ended.sessionValid, "maya-desktop is signed out by it", ended);
  const again = await post("/sign-in", { peer: "maya-desktop" });
  ok(again.status === 200 && again.value?.mode === "ready", "maya-desktop signs in again with the new password, ready", again.value);
  const timSees = await until(() => state("tim-desktop"), (s) => s?.notices?.[maya.userId]?.kind === "changed");
  ok(timSees?.notices?.[maya.userId]?.kind === "changed", "tim-desktop sees maya's key changed", timSees?.notices);
  const codes = { tim: await code("tim-desktop", "maya"), maya: await code("maya-desktop", "tim") };
  ok(CODE.test(codes.tim?.code ?? "") && codes.tim.code === codes.maya?.code, "their codes match again", codes);
  ok((await post("/accept", { peer: "tim-desktop", of: "maya" })).value?.accepted === true, "tim-desktop accepts maya's new key");
  const afterReset = "Welcome back, Maya";
  ok((await send("tim-desktop", "maya", afterReset)).status === 200, "tim-desktop sends maya");
  ok(await readsAs("maya-desktop", "tim", tim.userId, afterReset), "maya-desktop reads it");
  const mayasView = await messages("maya-desktop", "tim");
  ok([toMaya, fromNewKey, "hello from the desktop"].every((t) => mayasView.some((m) => m.text === t)), "maya-desktop still reads what came before the reset",
    mayasView.map((m) => m.text));
  ok(has(await messages("maya-desktop", "self"), maya.userId, mayaNote), "and her note");

  // A password code used on the computer that has the keys: it carries on, everything readable.
  const timsLast = "quiet marble otters 58";
  const here = await post("/reset", { peer: "tim-desktop", newPassword: timsLast });
  ok(here.status === 200 && here.value?.epoch === 2, "tim resets his password with a code on tim-desktop", here.value);
  const carried = await until(() => state("tim-desktop"), (s) => s?.mode === "ready" && !s.passwordChanged);
  ok(carried?.mode === "ready" && carried.sessionValid && !carried.passwordChanged && !carried.stuck, "tim-desktop is ready, and asks nothing more", carried);
  const afterOwn = await until(() => state("maya-desktop"), (s) => s?.notices?.[tim.userId]?.kind === "changed");
  ok(afterOwn?.notices?.[tim.userId]?.kind === "changed", "maya-desktop sees tim's key changed again", afterOwn?.notices);
  ok((await post("/accept", { peer: "maya-desktop", of: "tim" })).value?.accepted === true, "maya-desktop accepts it");
  const last = "Still me, with yet another password";
  ok((await send("tim-desktop", "maya", last)).status === 200 && (await readsAs("maya-desktop", "tim", tim.userId, last)), "tim-desktop writes and maya-desktop reads it");
  const all = await messages("tim-desktop", "maya");
  ok([toMaya, toTim, fromNewKey, afterReset].every((t) => all.some((m) => m.text === t)), "tim-desktop still reads everything from before", all.map((m) => m.text));

  // One computer may ask for its password to be checked six times a minute: this check has, and waits.
  const enter = (password) => until(() => post("/enter-password", { peer: "tim-desktop", password }), (r) => !r.value?.error?.startsWith("Too many"), 70_000, 3_000);
  const entered = await enter(timsLast);
  ok(entered.status === 200, "tim-desktop takes his password entered again", entered.value);
  const wrongPassword = await enter("not the password at all");
  ok(wrongPassword.status === 409 && wrongPassword.value?.error === "That password isn't right.", "and refuses a wrong one", wrongPassword.value);
  ok((await state("tim-desktop"))?.mode === "ready", "tim-desktop is still ready");

  const finalDb = (await get("/db")).value;
  ok(finalDb?.plaintextFound === false && finalDb.textsLookedFor >= 10, "nothing said is in flux.db, in any form", finalDb?.found);
  ok(finalDb?.secretsFound?.length === 0 && finalDb.secretsLookedFor >= 9, "nor is any password or code", finalDb?.secretsFound);
}

try {
  await main();
} catch (e) {
  ok(false, "the check ran to its end", e instanceof Error ? e.stack : String(e));
}
console.log(`failures=${failures}`);
process.exit(failures ? 1 : 0);
