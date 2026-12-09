// Flux's patch to livekit-client's frame encryption worker (docs/E2EE.md, "Screen share in the
// webview"). Applied as the worker is bundled: vite.config.ts runs it in development and in release
// builds, and the headless viewer test (scripts/e2ee-viewer-test) on the same file. It is written for
// one livekit-client version, pinned in package.json: any other version, or a worker whose code
// doesn't match, fails the build instead of shipping the worker unpatched.
//
// Unpatched, the worker decrypts a participant's frames only while the server says their latest
// track is encrypted (E2eeManager posts `enable` from the server's TrackInfo), and passes frames
// that end in the server's "server injected frame" trailer through as they are. A server could
// announce one unencrypted track for a member and have every frame of theirs, the ones on tracks
// marked encrypted included, go to the decoder as it came. Patched:
//
// - every remote frame is decrypted, whatever the server says; one that doesn't decrypt is dropped.
//   Only an empty frame (DTX) passes, as before: it has nothing in it to show or play;
// - frames with the server's trailer are no exception (they fail to decrypt like any other), and
//   the trailer the server sends (`setSifTrailer`) is never even stored: no client honours
//   server-injected frames or magic-byte passthrough (docs/E2EE.md, "No frame skips
//   decryption");
// - the worker reports what it decrypted: `{ kind: "fluxDecrypted", data: { participantIdentity,
//   trackId, keyIndex } }`, when a track's first frame decrypts, when the key index changes, and
//   at most once a second while it goes on. The app shows a track only once it has heard this
//   for it under a current group key (src/lib/e2ee/verified-frames.ts). An unpatched worker never
//   says it, so nothing is shown: the app fails closed.

/** The livekit-client version the edits are written against (package.json pins it). */
export const PATCHED_LIVEKIT_VERSION = "2.17.1";

/** The worker file the patch applies to, inside the livekit-client package. */
export const WORKER_FILE = "dist/livekit-client.e2ee.worker.mjs";

/** The worker's message for a decrypted frame. */
export const DECRYPTED_MESSAGE = "fluxDecrypted";

interface Edit {
  name: string;
  find: string;
  replace: string;
}

const EDITS: readonly Edit[] = [
  {
    name: "decrypt every remote frame, server-injected ones included",
    find: `      if (!this.isEnabled() ||
      // skip for decryption for empty dtx frames
      encodedFrame.data.byteLength === 0) {
        return controller.enqueue(encodedFrame);
      }
      if (isFrameServerInjected(encodedFrame.data, this.sifTrailer)) {
        encodedFrame.data = encodedFrame.data.slice(0, encodedFrame.data.byteLength - this.sifTrailer.byteLength);
        if (yield identifySifPayload(encodedFrame.data)) {
          workerLogger.debug('enqueue SIF', this.logContext);
          return controller.enqueue(encodedFrame);
        } else {
          workerLogger.warn('Unexpected SIF frame payload, dropping frame', this.logContext);
          return;
        }
      }
`,
    replace: `      // Flux: decrypted whatever the server says about encryption (src/lib/e2ee/worker-patch.ts).
      if (encodedFrame.data.byteLength === 0) {
        return controller.enqueue(encodedFrame);
      }
`,
  },
  {
    name: "report decrypted frames",
    find: `          this.keys.decryptionSuccess(keyIndex);
          if (decodedFrame) {
            return controller.enqueue(decodedFrame);`,
    replace: `          this.keys.decryptionSuccess(keyIndex);
          if (decodedFrame) {
            fluxReportDecrypted(this, keyIndex);
            return controller.enqueue(decodedFrame);`,
  },
  {
    name: "never take the server's injected-frame trailer",
    find: `function handleSifTrailer(trailer) {
  sifTrailer = trailer;
  participantCryptors.forEach(c => {
    c.setSifTrailer(trailer);
  });
}`,
    replace: `function handleSifTrailer(trailer) {
  // Flux: the server's trailer is never installed (src/lib/e2ee/worker-patch.ts).
}`,
  },
  {
    name: "the report itself",
    find: `// Operations using RTCRtpScriptTransform.
`,
    replace: `// Flux: tells the app a track's frames decrypt, and under which key index (src/lib/e2ee/worker-patch.ts).
function fluxReportDecrypted(cryptor, keyIndex) {
  const participantIdentity = cryptor.getParticipantIdentity();
  const trackId = cryptor.getTrackId();
  const said = participantIdentity + '\\n' + trackId + '\\n' + keyIndex;
  const now = Date.now();
  if (cryptor.fluxSaid === said && now - cryptor.fluxSaidAt < 1000) return;
  cryptor.fluxSaid = said;
  cryptor.fluxSaidAt = now;
  postMessage({ kind: '${DECRYPTED_MESSAGE}', data: { participantIdentity, trackId, keyIndex } });
}
// Operations using RTCRtpScriptTransform.
`,
  },
];

/**
 * The patched worker source. Throws when `version` isn't the one the edits are for, or when an
 * edit's code isn't in `source` exactly once.
 */
export function patchE2eeWorker(source: string, version: string): string {
  if (version !== PATCHED_LIVEKIT_VERSION) {
    throw new Error(
      `livekit-client ${version} is installed, but the e2ee worker patch (src/lib/e2ee/worker-patch.ts) is for ${PATCHED_LIVEKIT_VERSION}: check the edits against the new worker and update them`,
    );
  }
  let out = source;
  for (const { name, find, replace } of EDITS) {
    const at = out.indexOf(find);
    if (at < 0 || out.indexOf(find, at + 1) >= 0) {
      throw new Error(`the e2ee worker patch's edit "${name}" doesn't match livekit-client ${version}'s worker exactly once`);
    }
    out = out.slice(0, at) + replace + out.slice(at + find.length);
  }
  return out;
}

/** Whether `id` (a bundler module id, maybe with a query) is the worker the patch applies to. */
export function isE2eeWorker(id: string): boolean {
  return id.split("?")[0].replace(/\\/g, "/").endsWith(`/livekit-client/${WORKER_FILE}`);
}
