// One person's app in the voice move test (run.mjs): the app's own stores, gateway and call
// encryption, joined to a stand-in for the native engine (shell.ts). It does what the test says and
// reports ten times a second where it is and whom it hears.
import { gateway } from "@/lib/ws.js";
import { useAuthStore } from "@/stores/auth.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { engineReport } from "./shell.ts";

const post = (path: string, body: unknown) => fetch(path, { method: "POST", body: JSON.stringify(body) });

const actions: Record<string, (channelId: string) => unknown> = {
  join: (channelId) => useVoiceStore.getState().joinVoiceChannel(channelId),
  leave: () => useVoiceStore.getState().leaveVoiceChannel(),
  mute: () => useVoiceStore.getState().toggleMute(),
};

function report() {
  const s = useVoiceStore.getState();
  const screen = s.screenRoom as unknown as { engine?: { client?: { ws?: { url?: string } } }; state?: string } | null;
  return {
    at: Date.now(), engine: engineReport(), channelId: s.connectedChannelId, connecting: s.connecting, isMuted: s.isMuted,
    error: s.connectionError, encryption: s.e2ee?.state ?? null, inCall: s.participants.map((p) => p.userId),
    screen: screen ? screen.state ?? null : null,
  };
}

async function main() {
  localStorage.setItem("flux-debug", "true"); // Into chrome-<name>.log.
  await useAuthStore.getState().initialize();
  const connected = new Promise<void>((resolve) => gateway.onConnect(() => resolve()));
  gateway.connect();
  await connected;
  setInterval(() => void post("/report", report()).catch(() => {}), 100);
  for (;;) {
    const { id, action, channelId } = (await (await fetch("/command")).json()) as { id: number; action: string; channelId: string };
    let error: string | null = null;
    try {
      await actions[action](channelId);
    } catch (e) {
      error = String(e);
    }
    await post("/done", { id, error });
  }
}

main().catch((e) => post("/log", String(e?.stack ?? e)));
