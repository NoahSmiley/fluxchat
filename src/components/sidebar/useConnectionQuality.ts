import { useEffect, useState } from "react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore, type NativeStats } from "@/stores/voice/native.js";

export type ConnectionQuality = "excellent" | "good" | "poor" | "lost" | "unknown";

/** What the voice connection measures right now. */
export interface ConnectionReading {
  quality: ConnectionQuality;
  reconnecting: boolean;
  /** The measurements behind it, for a tooltip: "Connection good, jitter buffer 42 ms". */
  detail: string;
}

/** The native playout buffer's target follows the jitter of incoming audio (10 to 80 ms). */
const STEADY_JITTER_MS = 30;
const ROUGH_JITTER_MS = 60;

/** "Connection excellent", or "Connection measuring" before the first reading. */
const connection = (quality: ConnectionQuality) => `Connection ${quality === "unknown" ? "measuring" : quality}`;

/**
 * The desktop engine reports its connection state and how its playout buffer copes (the buffer
 * deepens with jitter; underruns mean audio arrived too late), not a network round trip.
 */
function nativeQuality(stats: NativeStats | null, newUnderruns: boolean): ConnectionQuality {
  if (!stats || stats.connection === "connecting" || stats.connection === null) return "unknown";
  if (stats.connection !== "connected") return "lost";
  if (newUnderruns || stats.playoutTargetMs > ROUGH_JITTER_MS) return "poor";
  return stats.playoutTargetMs > STEADY_JITTER_MS ? "good" : "excellent";
}

function nativeReading(stats: NativeStats | null, newUnderruns: boolean): ConnectionReading {
  const quality = nativeQuality(stats, newUnderruns);
  const detail = stats
    ? `${connection(quality)}, jitter buffer ${Math.round(stats.playoutTargetMs)} ms`
    : "Measuring the connection";
  return { quality, reconnecting: stats?.connection === "reconnecting", detail };
}

const sameReading = (a: ConnectionReading, b: ConnectionReading) =>
  a.quality === b.quality && a.reconnecting === b.reconnecting && a.detail === b.detail;

/**
 * The live connection's reading, null when not in voice. It follows the engine's stats (2 Hz in a
 * call) outside React: the panel re-renders when what it shows changes, not on every snapshot.
 */
export function useConnectionQuality(): ConnectionReading | null {
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  const [reading, setReading] = useState<ConnectionReading>(() => nativeReading(useNativeVoiceStore.getState().stats, false));

  useEffect(() => {
    if (!connected) return;
    let lastUnderruns: number | null = null;
    let shown: ConnectionReading | null = null;
    const follow = (stats: NativeStats | null) => {
      let newUnderruns = false;
      if (stats) {
        newUnderruns = lastUnderruns !== null && stats.playoutUnderruns > lastUnderruns;
        lastUnderruns = stats.playoutUnderruns;
      }
      const next = nativeReading(stats, newUnderruns);
      if (shown && sameReading(shown, next)) return;
      shown = next;
      setReading((current) => (sameReading(current, next) ? current : next));
    };
    follow(useNativeVoiceStore.getState().stats);
    return useNativeVoiceStore.subscribe((s, prev) => {
      if (s.stats !== prev.stats) follow(s.stats);
    });
  }, [connected]);

  return connected ? reading : null;
}
