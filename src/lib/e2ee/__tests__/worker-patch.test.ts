// @vitest-environment node
// The e2ee worker patch (src/lib/e2ee/worker-patch.ts) on the livekit-client worker installed: it
// applies, refuses another version, and the patched worker run for real (in a VM context, with
// Node's WebCrypto and web streams) drops every frame that doesn't decrypt, whatever the server
// said, where the worker as shipped passes them to the decoder.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { webcrypto } from "node:crypto";
import { ReadableStream, TransformStream, WritableStream } from "node:stream/web";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { DECRYPTED_MESSAGE, PATCHED_LIVEKIT_VERSION, WORKER_FILE, isE2eeWorker, patchE2eeWorker } from "../worker-patch";

const require = createRequire(import.meta.url);
// The package exports no package.json; its worker sits in dist/.
const livekitDir = dirname(dirname(require.resolve("livekit-client/e2ee-worker")));
const installed = JSON.parse(readFileSync(join(livekitDir, "package.json"), "utf8")) as { version: string };
const shipped = readFileSync(join(livekitDir, WORKER_FILE), "utf8");

const SALT = "LKFrameEncryptionKey";
const KEY = new Uint8Array(32).fill(9);
const OTHER_KEY = new Uint8Array(32).fill(3);
/** livekit-client's Opus silence frame: what a server may inject with its trailer. */
const OPUS_SILENCE = new Uint8Array([0xf8, 0xff, 0xfe, ...new Array(77).fill(0)]);
const SIF_TRAILER = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);

interface Frame {
  data: ArrayBuffer;
  timestamp: number;
  getMetadata(): { synchronizationSource: number };
}

/** An encoded audio frame (no `type`, so the worker treats it as audio: one clear header byte). */
function frame(bytes: Uint8Array, timestamp = 1): Frame {
  return { data: bytes.slice().buffer, timestamp, getMetadata: () => ({ synchronizationSource: 7 }) };
}

/** What a member's sender makes of `payload` under `key` at `keyIndex`, as LiveKit frames it. */
async function encrypted(payload: Uint8Array, key: Uint8Array, keyIndex: number): Promise<Frame> {
  const material = await webcrypto.subtle.importKey("raw", key, "PBKDF2", false, ["deriveKey"]);
  const aes = await webcrypto.subtle.deriveKey(
    { name: "PBKDF2", salt: new TextEncoder().encode(SALT), hash: "SHA-256", iterations: 100_000 },
    material,
    { name: "AES-GCM", length: 128 },
    false,
    ["encrypt"],
  );
  const header = payload.slice(0, 1);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await webcrypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, aes, payload.slice(1)));
  return frame(new Uint8Array([...header, ...cipher, ...iv, 12, keyIndex]));
}

/** The worker in a context of its own, as a browser would run it. */
function startWorker(source: string) {
  const posted: { kind: string; data: unknown }[] = [];
  const context: Record<string, unknown> = {
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    ReadableStream,
    WritableStream,
    TransformStream,
    setTimeout,
    clearTimeout,
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {}, trace() {} },
    postMessage: (message: { kind: string; data: unknown }) => posted.push(message),
  };
  context.self = context;
  vm.createContext(context);
  vm.runInContext(source, context);
  const send = (data: unknown) => (context.onmessage as (event: { data: unknown }) => void)({ data });
  /** Resolves once the worker has handled everything sent so far (`enable` is acknowledged). */
  const settled = async () => {
    const acks = posted.filter((m) => m.kind === "enable").length;
    send({ kind: "enable", data: { enabled: true, participantIdentity: "__sync" } });
    while (posted.filter((m) => m.kind === "enable").length === acks) await new Promise((r) => setTimeout(r, 5));
  };
  return { posted, send, settled };
}

/**
 * bob's frames through a worker, after the server said his tracks are unencrypted (`enable`
 * false; true with `serverSaysEncrypted`) and gave a server-injected-frame trailer. Returns what
 * reached the decoder, and what the worker said.
 */
async function decode(source: string, frames: Frame[], serverSaysEncrypted = false) {
  const worker = startWorker(source);
  worker.send({
    kind: "init",
    data: {
      loglevel: "silent",
      keyProviderOptions: { sharedKey: false, ratchetSalt: SALT, ratchetWindowSize: 0, failureTolerance: 10, keyringSize: 16 },
    },
  });
  const material = await webcrypto.subtle.importKey("raw", KEY, "PBKDF2", false, ["deriveBits", "deriveKey"]);
  worker.send({ kind: "setKey", data: { participantIdentity: "bob", keyIndex: 4, key: material } });
  worker.send({ kind: "setSifTrailer", data: { trailer: SIF_TRAILER } });
  worker.send({ kind: "enable", data: { enabled: serverSaysEncrypted, participantIdentity: "bob" } });
  await worker.settled();

  const out: Uint8Array[] = [];
  let closed!: () => void;
  const done = new Promise<void>((resolve) => (closed = resolve));
  let push!: (f: Frame | null) => void;
  const readable = new ReadableStream<Frame>({
    start(controller) {
      push = (f) => (f ? controller.enqueue(f) : controller.close());
    },
  });
  const writable = new WritableStream<Frame>({ write: (f) => void out.push(new Uint8Array(f.data)), close: () => closed() });
  worker.send({ kind: "decode", data: { readableStream: readable, writableStream: writable, trackId: "TR_bob", participantIdentity: "bob", isReuse: false } });
  for (const f of frames) push(f);
  push(null);
  // Every frame through the transform, then the stream closes.
  await done;
  return { out, posted: worker.posted };
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("the e2ee worker patch", () => {
  it("is for the livekit-client version installed, and refuses any other", () => {
    expect(installed.version).toBe(PATCHED_LIVEKIT_VERSION);
    expect(() => patchE2eeWorker(shipped, installed.version)).not.toThrow();
    expect(() => patchE2eeWorker(shipped, "2.17.2")).toThrow(/for 2\.17\.1/);
    // A worker whose code moved fails the build rather than ship unpatched.
    expect(() => patchE2eeWorker(shipped.replace("this.keys.decryptionSuccess(keyIndex);", "this.keys.ok(keyIndex);"), installed.version))
      .toThrow(/report decrypted frames/);
  });

  it("knows the worker by its path, query or not", () => {
    expect(isE2eeWorker(join(livekitDir, WORKER_FILE))).toBe(true);
    expect(isE2eeWorker(`${join(livekitDir, WORKER_FILE)}?worker_file&type=module`)).toBe(true);
    expect(isE2eeWorker(join(livekitDir, "dist/livekit-client.esm.mjs"))).toBe(false);
  });

  it("decrypts bob's frames whatever the server says, and drops the ones that don't decrypt", async () => {
    const speech = new Uint8Array([0x78, 1, 2, 3, 4, 5, 6, 7, 8]);
    const clear = new Uint8Array([0x78, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 4]);
    const injected = new Uint8Array([...OPUS_SILENCE, ...SIF_TRAILER]);
    // Fresh for each run: the worker rewrites a frame it decrypts in place.
    const frames = async () => [
      frame(clear),
      frame(injected),
      await encrypted(speech, OTHER_KEY, 4),
      await encrypted(speech, KEY, 4),
      frame(new Uint8Array()),
    ];

    const patched = await decode(patchE2eeWorker(shipped, installed.version), await frames());
    // Only the frame bob's key decrypts, and the empty one (DTX: nothing in it).
    expect(patched.out.map(hex)).toEqual([hex(speech), ""]);
    const reports = patched.posted.filter((m) => m.kind === DECRYPTED_MESSAGE);
    expect(reports.map((m) => m.data)).toEqual([{ participantIdentity: "bob", trackId: "TR_bob", keyIndex: 4 }]);

    // As shipped, the server's word was enough: the clear frame and the injected one went to the
    // decoder as they came, and nothing was decrypted.
    const unpatched = await decode(shipped, await frames());
    expect(unpatched.out.map(hex)).toContain(hex(clear));
    expect(unpatched.out.map(hex)).toContain(hex(injected));
    expect(unpatched.out.map(hex)).not.toContain(hex(speech));
    expect(unpatched.posted.some((m) => m.kind === DECRYPTED_MESSAGE)).toBe(false);
  }, 30_000);

  it("never passes a server-injected frame or magic bytes on a track that decrypts, even marked encrypted", async () => {
    const speech = new Uint8Array([0x78, 1, 2, 3, 4, 5, 6, 7, 8]);
    const forged = new Uint8Array([0x78, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55, 0x55]);
    const LK_ROCKS = new TextEncoder().encode("LK-ROCKS");
    // bob's track already decrypts; then the server's own frames on it.
    const frames = async () => [
      await encrypted(speech, KEY, 4),
      frame(new Uint8Array([...forged, ...SIF_TRAILER])),
      frame(new Uint8Array([...OPUS_SILENCE, ...SIF_TRAILER])),
      frame(new Uint8Array([...forged, ...LK_ROCKS])),
    ];

    const patched = await decode(patchE2eeWorker(shipped, installed.version), await frames(), true);
    // Only bob's own frame: nothing the server added skips decryption.
    expect(patched.out.map(hex)).toEqual([hex(speech)]);

    // As shipped, the server's silence frame with its trailer goes to the decoder as bob's (the
    // payload check keeps other audio out); magic bytes alone don't.
    const unpatched = await decode(shipped, await frames(), true);
    expect(unpatched.out.map(hex)).toEqual([hex(speech), hex(OPUS_SILENCE)]);
  }, 30_000);
});
