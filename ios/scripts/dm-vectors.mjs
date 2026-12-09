// The DM formats as the desktop makes them, for the iPhone's port (ios/FluxKit/Sources/FluxDM) to be
// held to: every value here comes from the desktop's own functions (src/lib/crypto.ts,
// src/lib/dm-keys/*, src/lib/password/vault.ts), bundled with esbuild and run on Node's WebCrypto.
// The only departures: key pairs the desktop makes non-extractable (device and signing keys) are
// made extractable here, so their private halves can go in the file, and a few module-private
// functions are exported from the bundle only (versions.ts `signed`; DMKeyAccount's claimSession,
// called as the desktop's own tests call its private methods). Ids are fixed and UUID-shaped,
// dates are fixed and in the past (mergeContacts ignores sightings dated in the future); keys,
// IVs and signatures are random, so each run writes a different, self-consistent file.
//
//   node ios/scripts/dm-vectors.mjs [out.json]
//     writes ios/FluxKit/Tests/FluxKitTests/Fixtures/dm/vectors.json (or out.json), then checks
//     it with the check below, so the check itself is held to the desktop's artifacts.
//
//   node ios/scripts/dm-vectors.mjs check <artifacts.json> [vectors.json]
//     opens and verifies, with the desktop's code, what the Swift side made: a JSON file with any
//     of the sections v1, v2, ring (one or a list), deviceSeals, versions, vaultSeals, reshares,
//     conversationKeys, safetyCodes, writeFields (and deviceStatements, contactStatements, claims),
//     each entry shaped as in vectors.json. Indexes (privateOf, publicOf, keyOf, devicePrivateOf,
//     signingOf) are into the file's own `keys` and `signingKeys` if it has them, else into
//     vectors.json's. One line per check; exits 1 on any failure.
//
// FLUX_NODE_MODULES: the desktop's node_modules, for esbuild (default the repo's).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundle } from "./dm-interop/bundle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const defaultOut = join(here, "../FluxKit/Tests/FluxKitTests/Fixtures/dm/vectors.json");

// api/dmKeys.ts sessionHash reads the session token from localStorage, as the app keeps it.
const kept = new Map();
globalThis.localStorage = {
  getItem: (k) => (kept.has(k) ? kept.get(k) : null),
  setItem: (k, v) => void kept.set(k, String(v)),
  removeItem: (k) => void kept.delete(k),
  key: (i) => [...kept.keys()][i] ?? null,
  clear: () => kept.clear(),
  get length() {
    return kept.size;
  },
};

const scratch = mkdtempSync(join(tmpdir(), "dm-vectors-"));
const bundled = await bundle({
  contents: [
    `export * as message from "@/lib/crypto.js";`,
    `export * as primitives from "@/lib/dm-keys/primitives.js";`,
    `export * as ring from "@/lib/dm-keys/ring.js";`,
    `export * as versions from "@/lib/dm-keys/versions.js";`,
    `export * as vaultKey from "@/lib/dm-keys/vault-key.js";`,
    `export * as codes from "@/lib/dm-keys/codes.js";`,
    `export * as contacts from "@/lib/dm-keys/contacts.js";`,
    `export * as shares from "@/lib/dm-keys/shares.js";`,
    `export * as vault from "@/lib/password/vault.js";`,
    `export { sessionHash } from "@/lib/api/dmKeys.js";`,
    `export { setUpMark, DMKeyAccount } from "@/lib/dm-keys/account.js";`,
  ].join("\n"),
  outfile: join(scratch, "desktop.mjs"),
  define: { "import.meta.env.VITE_SERVER_URL": '""', "import.meta.env.VITE_API_PORT": '""' },
  expose: { "lib/dm-keys/versions.ts": ["signed"] },
});
const d = await import(pathToFileURL(bundled).href);
rmSync(scratch, { recursive: true, force: true });

const { primitives: p, message, ring: R } = d;
const b64 = (bytes) => p.toBase64(bytes);
const unb64 = (text) => p.fromBase64(text);
const utf8 = (text) => new TextEncoder().encode(text);
const subtle = crypto.subtle;
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };

// ---- Fixed inputs ----

const USERS = {
  alice: "1f0c6a2e-4b7d-4e19-9c3a-5d8e2f7a1b04",
  bob: "7a3e9d10-2c4f-4a8b-b6e1-0f9d3c5a7e21",
  carol: "c4b2a8f6-9e1d-4c3b-8a7f-6d5e4f3a2b10",
  dave: "0e9d8c7b-6a5f-4e3d-9c2b-1a0f9e8d7c6b",
};
const DMS = {
  aliceBob: "5d2f8a1c-3e7b-4f90-a6d4-9b1c0e8f7a32",
  aliceNotes: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  bobCarol: "2b4d6f8a-0c1e-4a3b-9d5f-7e9a1c3b5d70",
  other: "e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b",
};
const at = (day, time = "12:00:00.000") => `2026-01-${String(day).padStart(2, "0")}T${time}Z`;
const deviceId = (name) => p.toBase64Url(utf8(name)); // 12 bytes, as newDevice makes them
const DEVICES = { mac: deviceId("macbook-air1"), pc: deviceId("windows-pc-2"), gone: deviceId("old-laptop-3"), mini: deviceId("mac-mini-004") };

// ---- Generating ----

async function generate(outPath) {
  const pairs = [];
  for (let i = 0; i < 4; i++) {
    const pair = await p.generateEcdhPair();
    const jwk = await p.exportPair(pair);
    pairs.push({ pair, jwk, id: await p.keyId(jwk.publicKey), wire: p.toWireKey(jwk.publicKey), raw: await p.rawPublic(pair.publicKey) });
  }
  const keys = pairs.map((k) => ({ privateJwk: k.jwk.privateKey, publicJwk: k.jwk.publicKey, wire: k.wire, keyId: k.id, raw: b64(k.raw) }));

  const signers = [];
  for (let i = 0; i < 2; i++) {
    const pair = await subtle.generateKey(ECDSA, true, ["sign", "verify"]);
    signers.push({ key: pair.privateKey, privateJwk: await subtle.exportKey("jwk", pair.privateKey), publicJwk: await subtle.exportKey("jwk", pair.publicKey) });
  }
  const signingKeys = signers.map(({ privateJwk, publicJwk }) => ({ privateJwk, publicJwk }));

  const conversationKey = async (dm, privateOf, publicOf) =>
    new Uint8Array(await subtle.exportKey("raw", await message.deriveDMKey(pairs[privateOf].pair.privateKey, pairs[publicOf].pair.publicKey, dm)));

  const conversationKeys = [];
  for (const [dm, privateOf, publicOf] of [[DMS.aliceBob, 0, 2], [DMS.aliceBob, 2, 0], [DMS.other, 0, 2], [DMS.aliceNotes, 0, 0], [DMS.bobCarol, 2, 3], [DMS.aliceBob, 1, 2]]) {
    conversationKeys.push({ dmChannelId: dm, privateOf, publicOf, raw: b64(await conversationKey(dm, privateOf, publicOf)) });
  }

  const aesFor = async (dm, privateOf, publicOf) => message.deriveDMKey(pairs[privateOf].pair.privateKey, pairs[publicOf].pair.publicKey, dm);

  const v1 = [];
  for (const [plaintext, privateOf, publicOf, dm, senderId] of [
    ["hello from the desktop", 0, 2, DMS.aliceBob],
    ["naïve café, Ünïcödé, 日本語, Ελληνικά", 2, 0, DMS.aliceBob],
    ["emoji 🎉 👩‍👩‍👧‍👦 🇺🇸 and a keycap 1️⃣", 0, 2, DMS.aliceBob],
    ["", 0, 2, DMS.aliceBob],
    ["line one\nline two\ttabbed \"quoted\" \\ back/slash", 3, 2, DMS.bobCarol],
    [(await d.setUpMark(USERS.alice)) + "marked: alice is set up", 0, 2, DMS.aliceBob, USERS.alice],
    [(await d.setUpMark(USERS.bob)) + "pasted with bob's mark", 0, 2, DMS.aliceBob, USERS.alice],
  ]) {
    const sealed = await message.encrypt(plaintext, await aesFor(dm, privateOf, publicOf));
    v1.push({ dmChannelId: dm, privateOf, publicOf, plaintext, sealed, ...(senderId && { senderId }) });
  }

  const v2 = [];
  for (const [plaintext, privateOf, publicOf, dm, senderId, setUp, id] of [
    ["hello in v2", 0, 2, DMS.aliceBob, USERS.alice, true, "0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b"],
    ["from bob, not set up yet", 2, 0, DMS.aliceBob, USERS.bob, false, "3c1d5e7f-9a2b-4c4d-8e6f-1a3b5c7d9e0f"],
    ["Ünïcödé 🎉   separator", 0, 2, DMS.aliceBob, USERS.alice, true, "a0b1c2d3-e4f5-4a6b-9c7d-8e9f0a1b2c3d"],
    ["", 3, 2, DMS.bobCarol, USERS.carol, true, "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e"],
    ["a note to myself", 0, 0, DMS.aliceNotes, USERS.alice, true, "c2d3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f"],
  ]) {
    const header = { id, from: pairs[privateOf].id, to: pairs[publicOf].id, setUp };
    const sealed = await message.encryptV2(plaintext, await aesFor(dm, privateOf, publicOf), { dmChannelId: dm, senderId }, header);
    v2.push({ dmChannelId: dm, senderId, privateOf, publicOf, header, plaintext, sealed });
  }

  const good = v2[0].sealed;
  const [, gid, gfrom, gto, , gbody] = good.split(":");
  const headerTexts = [
    good,
    v2[1].sealed,
    `${good}:extra`,
    `v2:${gid}:${gfrom}:${gto}:1`,
    `v2:${gid}:${gfrom}:${gto}:1:`,
    `v2:${gid.toUpperCase()}:${gfrom}:${gto}:1:${gbody}`,
    `v2:not-a-uuid:${gfrom}:${gto}:1:${gbody}`,
    `v2:${gid}:${gfrom.slice(1)}:${gto}:1:${gbody}`,
    `v2:${gid}:${gfrom}:${gto}+:1:${gbody}`,
    `v2:${gid}:${gfrom}:${gto}:2:${gbody}`,
    `v2:${gid}:${gfrom}:${gto}:true:${gbody}`,
    `v3:${gid}:${gfrom}:${gto}:1:${gbody}`,
    `V2:${gid}:${gfrom}:${gto}:1:${gbody}`,
    v1[0].sealed,
    "",
    "v2",
  ];
  const headers = headerTexts.map((text) => ({ text, header: message.messageHeader(text) }));

  const setUpMarks = [];
  for (const senderId of [USERS.alice, USERS.bob, USERS.carol, "user-alice"]) setUpMarks.push({ senderId, mark: await d.setUpMark(senderId) });

  // A ring with everything a ring holds.
  const ringUser = USERS.alice;
  const deviceKeys = [];
  for (let i = 0; i < 2; i++) deviceKeys.push(await p.exportPair(await p.generateEcdhPair()));
  const ringDevices = [];
  for (const [i, id, name, platform, fingerprint] of [
    [0, DEVICES.mac, "Alice's MacBook Air", "macOS", "a1b2 c3d4 e5f6 0718"],
    [1, DEVICES.pc, "DESKTOP-Ü7", "Windows", null],
  ]) {
    const keyed = { id, publicKey: deviceKeys[i].publicKey, signingKey: signers[i].publicJwk };
    const proof = await p.sign(signers[i].key, R.deviceStatement(ringUser, keyed));
    ringDevices.push({ ...keyed, name, platform, fingerprint, addedAt: at(3 + i), proof });
  }
  // As account.ts signedContact signs an entry: `by`, then the signature over contactStatement.
  const signedContact = async (contactId, c, signer, by) => {
    const entry = { ...c, by };
    delete entry.sig;
    return { ...entry, sig: await p.sign(signer.key, R.contactStatement(ringUser, contactId, entry)) };
  };
  const olderBobId = p.toBase64Url(await p.sha256(utf8("an older key of bob's")));
  const ringContacts = {
    [USERS.bob]: await signedContact(USERS.bob, {
      keyId: keys[2].keyId, publicKey: keys[2].wire, setUp: true, seenAt: at(6), seen: [olderBobId, keys[2].keyId], verified: true, opened: [keys[2].wire],
    }, signers[0], DEVICES.mac),
    [USERS.carol]: await signedContact(USERS.carol, {
      keyId: keys[3].keyId, publicKey: keys[3].wire, setUp: false, seenAt: at(7, "08:30:15.250"), seen: [keys[3].keyId], opened: [keys[3].wire, keys[1].wire],
    }, signers[1], DEVICES.pc),
  };
  const ring = {
    v: 1,
    userId: ringUser,
    current: keys[1].keyId,
    keys: [{ ...pairs[0].jwk, addedAt: at(2) }, { ...pairs[1].jwk, addedAt: at(5) }],
    devices: ringDevices,
    removedDevices: [DEVICES.gone],
    contacts: ringContacts,
    conversationKeys: { [DMS.aliceBob]: [b64(p.randomBytes(32)), b64(p.randomBytes(32))] },
  };
  const ringBackupKey = p.randomBytes(32);
  const ringVersion = 7;
  const ringData = await R.sealRing(ring, ringBackupKey, ringVersion);
  const reopened = await R.openRing(ringData, ringBackupKey, ringUser, ringVersion, ring.current);
  if (JSON.stringify(reopened) !== JSON.stringify(ring)) throw new Error("the ring doesn't open as it was sealed");

  const deviceSeals = [];
  for (const [userId, id, version, privateOf] of [[ringUser, DEVICES.mac, ringVersion, 2], [USERS.bob, DEVICES.mini, 1, 3]]) {
    const backupKey = version === ringVersion ? ringBackupKey : p.randomBytes(32);
    const sealed = await R.sealForDevice(backupKey, { id, publicKey: keys[privateOf].publicJwk }, userId, version);
    deviceSeals.push({ userId, deviceId: id, version, backupKey: b64(backupKey), devicePrivateOf: privateOf, devicePublicJwk: keys[privateOf].publicJwk, sealed });
  }

  const deviceStatements = [];
  for (const [device, signingOf] of [
    [{ id: DEVICES.mac, publicKey: keys[2].publicJwk, signingKey: signingKeys[0].publicJwk }, 0],
    [{ id: DEVICES.pc, publicKey: keys[3].publicJwk }, 1],
  ]) {
    const bytes = R.deviceStatement(ringUser, device);
    deviceStatements.push({ userId: ringUser, device, bytes: b64(bytes), proof: await p.sign(signers[signingOf].key, bytes), signingOf });
  }

  // A wire key is base64 of ASCII JSON whose values are base64url, so it never has "/" or "+"; an
  // entry is signed over whatever the server handed out all the same, and JSON.stringify leaves
  // both as they are (an encoder that writes "\/" signs other bytes).
  const slashed = `${keys[0].wire.slice(0, 20)}/+${keys[0].wire.slice(20)}`;
  const slashedId = keys[0].keyId;
  const contactStatements = [];
  for (const [accountId, contactId, contact] of [
    [USERS.alice, USERS.bob, { keyId: slashedId, publicKey: slashed, setUp: true, seenAt: at(9), by: DEVICES.mac, sig: "ignored" }],
    [USERS.alice, USERS.carol, { keyId: keys[3].keyId, publicKey: keys[3].wire, setUp: false, seenAt: at(10, "23:59:59.999") }],
    [USERS.bob, "user-Ünïcödé-日本", { keyId: keys[0].keyId, publicKey: keys[0].wire, setUp: true, seenAt: at(11), by: "dévice/ +\"q\"" }],
  ]) {
    contactStatements.push({ accountId, contactId, contact, bytes: b64(R.contactStatement(accountId, contactId, contact)) });
  }

  const versions = [];
  for (const [version, writer, deviceIds, signingOf] of [
    [ringVersion, DEVICES.mac, [DEVICES.pc, DEVICES.mac, DEVICES.mini], 0],
    [12, DEVICES.pc, ["zz-last", "_underscore", "-dash", "Upper9", "lower_a"], 1],
  ]) {
    const backupKey = version === ringVersion ? ringBackupKey : p.randomBytes(32);
    const sealedFor = {};
    for (const [i, id] of deviceIds.entries()) sealedFor[id] = await R.sealForDevice(backupKey, { id, publicKey: deviceKeys[i % 2].publicKey }, ringUser, version);
    const content = {
      userId: ringUser,
      version,
      writer,
      publicKey: keys[1].wire,
      sealedKey: await d.vaultKey.sealBackupKey(backupKey, d.vault.newVaultKey(), ringUser),
      deviceKeys: sealedFor,
      data: version === ringVersion ? ringData : await R.sealRing({ ...ring }, backupKey, version),
    };
    const signature = await d.versions.signVersion(content, signers[signingOf].key);
    if (!(await d.versions.verifyVersion(content, signature, signingKeys[signingOf].publicJwk))) throw new Error("a version doesn't verify");
    versions.push({ content, signedBytes: b64(d.versions.__signed(content)), signature, signingOf });
  }

  const writeFields = [];
  for (const [userId, replacing] of [[ringUser, null], [ringUser, p.randomBytes(32)], [USERS.bob, p.randomBytes(32)]]) {
    const backupKey = p.randomBytes(32);
    const fields = await d.versions.writeFields(backupKey, replacing, userId);
    writeFields.push({ userId, backupKey: b64(backupKey), replacing: replacing && b64(replacing), writeVerifier: fields.writeVerifier, writeProof: fields.writeProof ?? null });
  }

  const vaultSeals = [];
  for (const userId of [ringUser, USERS.bob]) {
    const vaultKey = d.vault.newVaultKey();
    const backupKey = p.randomBytes(32);
    vaultSeals.push({ userId, vaultKey, backupKey: b64(backupKey), sealed: await d.vaultKey.sealBackupKey(backupKey, vaultKey, userId) });
  }

  const safetyCodes = [];
  for (const [a, b] of [
    [{ userId: USERS.alice, keyOf: 0 }, { userId: USERS.bob, keyOf: 2 }],
    [{ userId: USERS.bob, keyOf: 2 }, { userId: USERS.alice, keyOf: 0 }],
    [{ userId: USERS.carol, keyOf: 3 }, { userId: USERS.bob, keyOf: 1 }],
    [{ userId: USERS.dave, keyOf: 1 }, { userId: USERS.alice, keyOf: 1 }],
  ]) {
    const code = await d.codes.safetyCode({ userId: a.userId, key: pairs[a.keyOf].raw }, { userId: b.userId, key: pairs[b.keyOf].raw });
    safetyCodes.push({ a, b, code });
  }
  const digitGroups = [];
  for (const [input, groups] of [[p.randomBytes(32), 6], [utf8("flux"), 2], [new Uint8Array(0), 1], [new Uint8Array(32).fill(255), 6]]) {
    digitGroups.push({ input: b64(input), groups, code: await d.codes.digitGroups(input, groups) });
  }

  // As account.ts reshare seals one: under the conversation key of the sender's key and the
  // recipient's accepted key, {keys} as JSON, bound to the conversation, sender and recipient key.
  const reshares = [];
  for (const [dm, senderId, privateOf, publicOf, count] of [[DMS.aliceBob, USERS.alice, 1, 2, 3], [DMS.bobCarol, USERS.carol, 3, 2, 0], [DMS.aliceBob, USERS.bob, 2, 1, 1]]) {
    const shared = [];
    for (let i = 0; i < count; i++) shared.push(b64(p.randomBytes(32)));
    const cipher = await aesFor(dm, privateOf, publicOf);
    const sealed = await p.seal(cipher, utf8(JSON.stringify({ keys: shared })), p.aad("flux-dm-reshare-v1", dm, senderId, pairs[publicOf].id));
    reshares.push({ dmChannelId: dm, senderId, recipientKeyId: pairs[publicOf].id, privateOf, publicOf, keys: shared, sealed });
  }

  const aKey = b64(p.randomBytes(32));
  const manyKeys = Array.from({ length: 257 }, () => b64(p.randomBytes(32)));
  const sharedInputs = [
    utf8(JSON.stringify({ keys: [aKey, reshares[0].keys[0]] })),
    utf8(JSON.stringify({ keys: [] })),
    utf8(JSON.stringify({ keys: manyKeys.slice(0, 256) })),
    utf8(JSON.stringify({ keys: manyKeys })),
    utf8(JSON.stringify({ keys: [aKey, "not a key"] })),
    utf8(JSON.stringify({ keys: [aKey, 5] })),
    utf8(JSON.stringify({ keys: aKey })),
    utf8(JSON.stringify({ keys: [aKey], extra: true })),
    utf8(JSON.stringify([aKey])),
    utf8("null"),
    utf8(`"${aKey}"`),
    utf8("{\"keys\": [\"" + aKey + "\"]"),
    new Uint8Array([0x7b, 0x22, 0x6b, 0xff, 0xfe, 0x22, 0x7d]),
    new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(JSON.stringify({ keys: [aKey] }))]),
    new Uint8Array(0),
  ];
  const sharedKeys = sharedInputs.map((plain) => ({ plain: b64(plain), result: d.shares.sharedKeys(plain) }));

  const isConversationKey = [
    aKey, aKey.slice(0, 43), aKey + "=", `${aKey.slice(0, 42)}B=`, `${aKey.slice(0, 42)}A=`, `${aKey.slice(0, 42)}w=`,
    b64(p.randomBytes(31)), b64(p.randomBytes(33)), aKey.replace(/[+/]/g, "-").replace(/^./, "_"), aKey.slice(0, 43) + "-",
    "", 32, null, [aKey], { key: aKey },
  ].map((value) => ({ value, result: R.isConversationKey(value) }));

  // contacts.ts observe: what a sighting means given what is kept.
  const ids = Array.from({ length: 6 }, (_, i) => p.toBase64Url(new Uint8Array(32).fill(i + 1)));
  const sighting = (currentOf, setUp, history, day) => ({ currentId: keys[currentOf].keyId, currentWire: keys[currentOf].wire, setUp, historyIds: history, at: at(day) });
  const kept = (keyOf, setUp, seen, day, extra = {}) => ({ keyId: keys[keyOf].keyId, publicKey: keys[keyOf].wire, setUp, seenAt: at(day), seen, ...extra });
  const longHistory = Array.from({ length: 300 }, (_, i) => p.toBase64Url(utf8(`key-${String(i).padStart(28, "0")}`)));
  const observeCases = [
    [null, sighting(2, false, [ids[0], ids[1]], 12)],
    [null, sighting(2, true, [ids[0], ids[0], keys[2].keyId], 12)],
    [null, sighting(2, false, longHistory, 12)],
    [kept(2, true, [keys[2].keyId], 10), sighting(2, true, [keys[2].keyId], 12)],
    [kept(2, true, [keys[2].keyId], 10, { opened: [keys[2].wire], verified: true }), sighting(3, true, [keys[3].keyId, keys[2].keyId], 12)],
    [kept(2, true, [keys[3].keyId, keys[2].keyId], 10), sighting(3, true, [keys[3].keyId, keys[2].keyId], 12)],
    [kept(2, true, [keys[2].keyId], 10), sighting(3, true, [], 12), null, [keys[3].keyId]],
    [kept(2, true, [keys[2].keyId], 10), sighting(3, true, [], 12), [keys[2].keyId, keys[3].keyId]],
    [kept(2, false, [keys[2].keyId, ids[2]], 10), sighting(3, true, [keys[3].keyId], 12)],
    [kept(2, false, [keys[2].keyId, keys[3].keyId], 10), sighting(3, true, [keys[3].keyId], 12)],
    [kept(2, false, [keys[2].keyId], 10, { opened: [keys[2].wire] }), sighting(3, false, [keys[3].keyId, keys[2].keyId], 12)],
    [kept(2, false, [keys[2].keyId], 10), sighting(2, false, [keys[2].keyId], 12)],
    [kept(2, false, [keys[2].keyId], 10), sighting(2, true, [keys[2].keyId], 12)],
    [kept(2, false, [keys[2].keyId], 10), sighting(2, false, [ids[3]], 12)],
    [kept(2, false, undefined, 10), sighting(3, false, [], 12)],
    [kept(2, false, [keys[2].keyId], 10), sighting(3, false, longHistory, 12), [keys[2].keyId]],
  ];
  const observe = observeCases.map(([known, s, trusted = null, movedOn = null]) => ({
    known, sighting: s, trusted, movedOn, result: d.contacts.observe(known ?? undefined, s, trusted ?? undefined, movedOn ?? undefined),
  }));

  const contact = (keyOf, setUp, seenAt, extra = {}) => ({ keyId: keys[keyOf].keyId, publicKey: keys[keyOf].wire, setUp, seenAt, ...extra });
  const wires = Array.from({ length: 20 }, (_, i) => `wire-${i}`);
  const mergeContactCases = [
    [{}, {}],
    [{ [USERS.bob]: contact(2, false, at(10)) }, { [USERS.bob]: contact(3, false, at(11)) }],
    [{ [USERS.bob]: contact(2, false, at(12)) }, { [USERS.bob]: contact(3, true, at(11)) }],
    [{ [USERS.bob]: contact(2, false, at(11)) }, { [USERS.bob]: contact(3, true, at(11)) }],
    [{ [USERS.bob]: contact(2, true, at(11)) }, { [USERS.bob]: contact(3, false, at(11)) }],
    [{ [USERS.bob]: contact(2, true, at(11)) }, { [USERS.bob]: contact(3, true, at(11)) }],
    [{ [USERS.bob]: contact(2, false, at(10), { opened: wires.slice(0, 10) }) }, { [USERS.bob]: contact(3, false, at(11), { opened: wires.slice(5, 15) }) }],
    [{ [USERS.bob]: contact(2, false, at(12), { opened: wires.slice(0, 3) }) }, { [USERS.bob]: contact(3, false, at(11), { opened: wires.slice(3, 6) }) }],
    [{ [USERS.bob]: contact(2, false, at(10)), [USERS.carol]: contact(3, true, at(9)) }, { [USERS.dave]: contact(1, false, at(8)) }],
    [{ [USERS.bob]: contact(2, false, "2099-01-01T00:00:00.000Z") }, { [USERS.bob]: contact(3, false, at(11)) }],
    [{ [USERS.bob]: contact(2, false, at(11)) }, { [USERS.bob]: contact(3, false, "2099-01-01T00:00:00.000Z"), [USERS.carol]: contact(3, false, at(9)) }],
    [{ [USERS.bob]: contact(2, false, "2026-01-11T12:00:00Z") }, { [USERS.bob]: contact(3, false, "2026-01-11T12:00:00.000Z") }],
  ];
  const mergeContacts = mergeContactCases.map(([a, b]) => ({ a, b, result: R.mergeContacts(a, b) }));

  const ck = Array.from({ length: 6 }, () => b64(p.randomBytes(32)));
  const many = Array.from({ length: 520 }, () => b64(p.randomBytes(32)));
  const mergeConversationKeyCases = [
    [{}, {}],
    [{ [DMS.aliceBob]: [ck[0], ck[1]] }, { [DMS.aliceBob]: [ck[1], ck[2]] }],
    [{ [DMS.aliceBob]: [ck[0]] }, { [DMS.bobCarol]: [ck[3]] }],
    [{ [DMS.aliceBob]: [ck[0], "bad"] }, { [DMS.aliceBob]: [ck[1], "also bad"] }],
    [{ [DMS.aliceBob]: [ck[0], "kept as it is"] }, { [DMS.bobCarol]: [ck[4]] }],
    [{ [DMS.aliceBob]: many.slice(0, 500) }, { [DMS.aliceBob]: many.slice(490) }],
    [{}, { [DMS.aliceBob]: [] }],
  ];
  const mergeConversationKeys = mergeConversationKeyCases.map(([a, b]) => ({ a, b, result: R.mergeConversationKeys(a, b) }));

  // account.ts claimSession, run on a DMKeyAccount whose record holds the computer's id and
  // signing key, the session token where the app keeps it.
  const claims = [];
  for (const [userId, id, token, signingOf] of [
    [USERS.alice, DEVICES.mac, "flux-session-token-for-alice-0001", 0],
    [USERS.bob, DEVICES.pc, "dGhpcyBpcyBhIHRva2VuIHdpdGggLyBhbmQgKw==", 1],
  ]) {
    localStorage.setItem("flux-session-token", token);
    const account = new d.DMKeyAccount(userId, { sessionHash: d.sessionHash }, null, async () => ({ name: "x", platform: "macOS", fingerprint: null }));
    account.local = { userId, deviceId: id, signingKey: { publicKey: signingKeys[signingOf].publicJwk, privateKey: signers[signingOf].key } };
    const claim = await account.claimSession();
    const sessionHash = await d.sessionHash();
    const statement = utf8(JSON.stringify(["flux-dm-session-v1", userId, id, sessionHash]));
    if (!(await p.verify(signingKeys[signingOf].publicJwk, claim.proof, statement))) throw new Error("claimSession signs other bytes");
    claims.push({ userId, deviceId: id, token, sessionHash, statement: b64(statement), signingKey: claim.signingKey, proof: claim.proof, signingOf });
  }
  localStorage.removeItem("flux-session-token");

  const json = [
    "plain", "a/b/c", "back\\slash", "\"quoted\"", "tab\tnew\nline\rcr\bbs\fff", "\u0000\u0001\u001f\u007f", "  ",
    "naïve 日本 🎉  nbsp ﻿bom", "<html> & 'single'", ["flux-dm-version-v1", "user", 7, "dev/ice+", [["b", "x/y"], ["a", "z"]], "data=="],
    [], [[[]]], 0, -1, 1.5, 0.1, 1e21, 123456789, 2 ** 53, true, false, null, { keys: ["a/b", "c+d"] }, { b: 1, a: 2, 10: "ten", 1: "one" },
    { nested: { list: [1, "two", null, true], empty: {} } },
  ].map((value) => ({ value, text: JSON.stringify(value) }));

  const vectors = {
    source: "ios/scripts/dm-vectors.mjs: src/lib/crypto.ts, src/lib/dm-keys/*, src/lib/password/vault.ts, run on Node's WebCrypto",
    keys, signingKeys, conversationKeys, v1, v2, headers, setUpMarks,
    ring: { userId: ringUser, version: ringVersion, currentKeyId: ring.current, backupKey: b64(ringBackupKey), ring, data: ringData },
    deviceSeals, deviceStatements, contactStatements, versions, writeFields, vaultSeals, safetyCodes, digitGroups, reshares,
    sharedKeys, isConversationKey, observe, mergeContacts, mergeConversationKeys, claims, json,
  };
  writeFileSync(outPath, JSON.stringify(vectors, null, 1) + "\n");
  console.log(`wrote ${outPath}`);
}

// ---- Checking what the Swift side made ----

/** Equal as JSON values, whatever order an object's keys come in. */
function same(a, b) {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
}

async function check(file, vectorsFile) {
  const theirs = JSON.parse(readFileSync(file, "utf8"));
  const base = vectorsFile ? JSON.parse(readFileSync(vectorsFile, "utf8")) : {};
  const keys = theirs.keys ?? base.keys ?? [];
  const signingKeys = theirs.signingKeys ?? base.signingKeys ?? [];
  const privateOf = (i) => p.importPrivate(keys[i].privateJwk);
  const publicOf = (i) => p.importPublic(keys[i].publicJwk);
  const conv = async (dm, mine, other) => message.deriveDMKey(await privateOf(mine), await publicOf(other), dm);
  let failures = 0;
  let checked = 0;
  const run = async (name, entry, test) => {
    checked++;
    try {
      const problem = await test(entry);
      if (problem) throw new Error(problem);
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const list = (section) => (Array.isArray(theirs[section]) ? theirs[section] : theirs[section] ? [theirs[section]] : []);
  const checks = {
    // Both people derive it: the reader with their own private key and the other's public key.
    conversationKeys: async (e) => {
      const ours = b64(new Uint8Array(await subtle.exportKey("raw", await conv(e.dmChannelId, e.privateOf, e.publicOf))));
      const back = b64(new Uint8Array(await subtle.exportKey("raw", await conv(e.dmChannelId, e.publicOf, e.privateOf))));
      if (e.raw !== ours) return `raw is ${e.raw}, the desktop derives ${ours}`;
      if (ours !== back) return "the two sides derive different keys";
    },
    v1: async (e) => {
      const text = await message.decrypt(e.sealed, await conv(e.dmChannelId, e.publicOf, e.privateOf));
      if (text !== e.plaintext) return `opens as ${JSON.stringify(text)}`;
    },
    v2: async (e) => {
      const header = message.messageHeader(e.sealed);
      if (e.header && !same(header, e.header)) return `its header reads ${JSON.stringify(header)}`;
      const text = await message.decryptV2(e.sealed, await conv(e.dmChannelId, e.publicOf, e.privateOf), { dmChannelId: e.dmChannelId, senderId: e.senderId });
      if (text !== e.plaintext) return `opens as ${JSON.stringify(text)}`;
    },
    ring: async (e) => {
      const opened = await R.openRing(e.data, unb64(e.backupKey), e.userId, e.version, e.currentKeyId);
      if (e.ring && !same(opened, e.ring)) return "opens to another ring than the one given";
    },
    deviceSeals: async (e) => {
      const opened = await R.openForDevice(e.sealed, await privateOf(e.devicePrivateOf), e.userId, e.deviceId, e.version);
      if (b64(opened) !== e.backupKey) return `opens to ${b64(opened)}`;
    },
    versions: async (e) => {
      if (e.signedBytes !== undefined && e.signedBytes !== b64(d.versions.__signed(e.content))) return "signedBytes aren't the bytes the desktop signs";
      if (!(await d.versions.verifyVersion(e.content, e.signature, signingKeys[e.signingOf].publicJwk))) return "the signature doesn't verify";
    },
    vaultSeals: async (e) => {
      const opened = await d.vaultKey.openBackupKey(e.sealed, e.vaultKey, e.userId);
      if (b64(opened) !== e.backupKey) return `opens to ${b64(opened)}`;
    },
    reshares: async (e) => {
      const plain = await p.open(await conv(e.dmChannelId, e.publicOf, e.privateOf), e.sealed, p.aad("flux-dm-reshare-v1", e.dmChannelId, e.senderId, e.recipientKeyId));
      const got = d.shares.sharedKeys(plain);
      if (!got) return "opens, but isn't a share the desktop takes";
      if (e.keys && !same(got, e.keys)) return `holds ${JSON.stringify(got)}`;
    },
    safetyCodes: async (e) => {
      const code = await d.codes.safetyCode({ userId: e.a.userId, key: unb64(keys[e.a.keyOf].raw) }, { userId: e.b.userId, key: unb64(keys[e.b.keyOf].raw) });
      if (code !== e.code) return `the desktop's code is ${code}`;
    },
    writeFields: async (e) => {
      const fields = await d.versions.writeFields(unb64(e.backupKey), e.replacing ? unb64(e.replacing) : null, e.userId);
      if (fields.writeVerifier !== e.writeVerifier) return `writeVerifier is ${fields.writeVerifier} on the desktop`;
      if ((fields.writeProof ?? null) !== (e.writeProof ?? null)) return `writeProof is ${fields.writeProof ?? null} on the desktop`;
    },
    deviceStatements: async (e) => {
      const bytes = R.deviceStatement(e.userId, e.device);
      if (e.bytes !== undefined && e.bytes !== b64(bytes)) return "bytes aren't the statement the desktop signs";
      if (e.proof !== undefined && !(await p.verify(signingKeys[e.signingOf].publicJwk, e.proof, bytes))) return "the proof doesn't verify";
    },
    contactStatements: async (e) => {
      const bytes = b64(R.contactStatement(e.accountId, e.contactId, e.contact));
      if (bytes !== e.bytes) return "bytes aren't the statement the desktop signs";
    },
    claims: async (e) => {
      const statement = utf8(JSON.stringify(["flux-dm-session-v1", e.userId, e.deviceId, e.sessionHash]));
      if (e.statement !== undefined && e.statement !== b64(statement)) return "statement isn't the one the desktop signs";
      if (e.token !== undefined) {
        const hash = b64(new Uint8Array(await subtle.digest("SHA-256", utf8(e.token))));
        if (hash !== e.sessionHash) return `the token's hash is ${hash}`;
      }
      if (e.proof !== undefined) {
        const jwk = e.signingKey ? JSON.parse(atob(e.signingKey)) : signingKeys[e.signingOf].publicJwk;
        if (!(await p.verify(jwk, e.proof, statement))) return "the proof doesn't verify";
      }
    },
  };
  for (const [section, test] of Object.entries(checks)) {
    for (const [i, entry] of list(section).entries()) await run(`${section}[${i}]`, entry, test);
  }
  console.log(`${checked} checked, ${failures} failed`);
  return failures;
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "check") {
  if (!rest[0]) {
    console.error("usage: node ios/scripts/dm-vectors.mjs check <artifacts.json> [vectors.json]");
    process.exit(2);
  }
  const failures = await check(rest[0], rest[1] ?? defaultOut);
  process.exit(failures ? 1 : 0);
} else {
  const outPath = mode ?? defaultOut;
  await generate(outPath);
  const failures = await check(outPath, outPath);
  process.exit(failures ? 1 : 0);
}
