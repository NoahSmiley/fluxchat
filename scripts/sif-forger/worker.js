// The forger's e2ee worker (scripts/sif-forger/run.mjs): stands in for livekit-client's, so the
// track goes out marked encrypted, and makes each outgoing audio frame what the server could put
// on a member's track. In turn, for PHASE_MS each:
//
//   encrypted    LiveKit's frame encryption under the member's key (the receiver decrypts it:
//                the track is one that already decrypted, as in a real call)
//   sif-server   the frame in clear, with the server's server-injected-frame trailer after it
//   sif-silence  LiveKit's Opus silence frame (a "known SIF payload") with the trailer
//   lk-rocks     the frame in clear with "LK-ROCKS" after it (the Swift SDK's default magic bytes)
//
// It tells the page each phase as it starts, and the trailer the server sent.

const PHASES = ["encrypted", "sif-server", "sif-silence", "lk-rocks"];
const PHASE_MS = 3000;
const SALT = "LKFrameEncryptionKey";
const LK_ROCKS = new TextEncoder().encode("LK-ROCKS");
// The SFU's own silence frame, as livekit-client and libwebrtc know it (80 bytes).
const OPUS_SILENCE = new Uint8Array(80);
OPUS_SILENCE.set([0xf8, 0xff, 0xfe]);

let trailer = null;
let aes = null;
let keyIndex = 0;
let startedAt = null;
let announced = null;

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const concat = (a, b) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

async function deriveKey(raw) {
  const material = await crypto.subtle.importKey("raw", raw, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: new TextEncoder().encode(SALT), hash: "SHA-256", iterations: 100000 },
    material,
    { name: "AES-GCM", length: 128 },
    false,
    ["encrypt"],
  );
}

/** As LiveKit frames it: the first byte in clear (audio), AES-GCM, the IV, then [12, key index]. */
async function encrypt(data) {
  const header = data.slice(0, 1);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, aes, data.slice(1)));
  const out = new Uint8Array(header.length + cipher.length + iv.length + 2);
  out.set(header);
  out.set(cipher, 1);
  out.set(iv, 1 + cipher.length);
  out.set([12, keyIndex], 1 + cipher.length + iv.length);
  return out;
}

function phase() {
  startedAt ??= Date.now();
  const n = Math.floor((Date.now() - startedAt) / PHASE_MS);
  const name = n < PHASES.length ? PHASES[n] : "done";
  if (name !== announced) {
    announced = name;
    postMessage({ kind: "fluxPhase", data: { phase: name } });
  }
  return name;
}

async function forge(frame, controller) {
  try {
    await rewrite(frame, controller);
  } catch (err) {
    postMessage({ kind: "fluxError", data: { error: String(err) } });
  }
}

async function rewrite(frame, controller) {
  if (!aes) return;
  const data = new Uint8Array(frame.data);
  switch (phase()) {
    case "encrypted":
      frame.data = (await encrypt(data)).buffer;
      break;
    case "sif-server":
      if (!trailer) return;
      frame.data = concat(data, trailer).buffer;
      break;
    case "sif-silence":
      if (!trailer) return;
      frame.data = concat(OPUS_SILENCE, trailer).buffer;
      break;
    case "lk-rocks":
      frame.data = concat(data, LK_ROCKS).buffer;
      break;
    default:
      return;
  }
  controller.enqueue(frame);
}

onmessage = async ({ data: message }) => {
  const { kind, data } = message ?? {};
  switch (kind) {
    case "init":
      postMessage({ kind: "initAck", data: { enabled: false } });
      return;
    case "enable":
      postMessage({ kind: "enable", data });
      return;
    case "setSifTrailer":
      trailer = new Uint8Array(data.trailer);
      postMessage({ kind: "fluxTrailer", data: { trailer: hex(trailer) } });
      return;
    case "fluxKey":
      keyIndex = data.index;
      aes = await deriveKey(new Uint8Array(data.key));
      postMessage({ kind: "fluxReady", data: {} });
      return;
    case "encode":
      data.readableStream
        .pipeThrough(new TransformStream({ transform: forge }))
        .pipeTo(data.writableStream)
        .catch((err) => postMessage({ kind: "fluxError", data: { error: `the sender's stream: ${err}` } }));
      // Phases move on with the clock, frames or not.
      setInterval(phase, 100);
      return;
    case "decode":
      data.readableStream.pipeTo(data.writableStream);
      return;
  }
};
