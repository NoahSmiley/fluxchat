// The forger's page (scripts/sif-forger/run.mjs): a member's microphone in a call, published by
// livekit-client as an encrypted track, whose frames worker.js rewrites as the server could.
import { ExternalE2EEKeyProvider, Room } from "livekit-client";

interface Config {
  url: string;
  token: string;
  /** The member's frame key, hex, and its ring slot. */
  key: string;
  index: number;
}

const report = (line: Record<string, unknown>) => void fetch("/line", { method: "POST", body: JSON.stringify(line) });

async function main() {
  const config = (await (await fetch("/config")).json()) as Config;
  const worker = new Worker("/worker.js");
  worker.addEventListener("message", (event: MessageEvent) => {
    const { kind, data } = event.data ?? {};
    if (kind === "fluxPhase") report({ phase: data.phase });
    if (kind === "fluxTrailer") report({ trailer: data.trailer });
    if (kind === "fluxError") report({ workerError: data.error });
  });
  const key = Uint8Array.from(config.key.match(/../g)!.map((h) => parseInt(h, 16)));
  worker.postMessage({ kind: "fluxKey", data: { key, index: config.index } });
  const room = new Room({ e2ee: { keyProvider: new ExternalE2EEKeyProvider(), worker } });
  await room.setE2EEEnabled(true);
  await room.connect(config.url, config.token);
  await room.localParticipant.setMicrophoneEnabled(true);
  report({ published: true });
}

main().catch((err) => report({ error: String(err) }));
