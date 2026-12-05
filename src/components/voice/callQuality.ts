import { useEffect, useState } from "react";
import type { Room } from "livekit-client";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore } from "@/stores/voice/native.js";

/**
 * How good the call's connection is, measured. Voice runs in the native engine, which reports
 * its playout buffer but no network figures, so the round trip comes from the screen room's
 * transport (the same path to the same server); loss and jitter stay unknown.
 */

export type QualityGrade = "good" | "fair" | "poor" | "unknown";

interface Playout {
  /** Audio buffered for playback, and the buffer's adaptive target (it follows the jitter), ms. */
  bufferMs: number;
  targetMs: number;
  /** Times a remote stream ran dry, and the audio concealed over the call, ms. */
  underruns: number;
  concealedMs: number;
}

export interface CallQuality {
  grade: QualityGrade;
  reconnecting: boolean;
  /** Round trip to the voice server, ms. */
  rttMs: number | null;
}

const POLL_MS = 2000;

interface StatsEntry {
  type: string;
  nominated?: boolean;
  state?: string;
  currentRoundTripTime?: number;
}

/** The round trip of the selected ICE candidate pair in a WebRTC stats report, ms. */
export function readRtt(entries: Iterable<StatsEntry>): number | null {
  let rtt: number | null = null;
  for (const s of entries) {
    if (s.type === "candidate-pair" && (s.nominated || s.state === "succeeded") && typeof s.currentRoundTripTime === "number") {
      rtt = s.currentRoundTripTime * 1000;
    }
  }
  return rtt;
}

/** good under 150 ms, poor over 300 ms; unknown with nothing measured. */
export function gradeOf(rttMs: number | null): QualityGrade {
  if (rttMs === null) return "unknown";
  if (rttMs > 300) return "poor";
  if (rttMs > 150) return "fair";
  return "good";
}

async function sample(room: Room | null): Promise<number | null> {
  const transports = room?.engine?.pcManager;
  const source = transports?.subscriber ?? transports?.publisher;
  if (!source) return null;
  try {
    const report = await source.getStats();
    return readRtt(report.values() as Iterable<StatsEntry>);
  } catch {
    return null;
  }
}

/**
 * The connection figures for the call we are in, refreshed every 2 s. A poll that measures what
 * the last one did changes nothing, so the readout re-renders only when its figures move.
 */
export function useCallQuality(): CallQuality {
  const room = useVoiceStore((s) => s.screenRoom);
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  const reconnecting = useNativeVoiceStore((s) => s.stats?.connection === "reconnecting");
  const [rttMs, setRttMs] = useState<number | null>(null);

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    const poll = async () => {
      const next = await sample(room);
      if (!cancelled) setRttMs(next);
    };
    void poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [room, connected]);

  return { rttMs, grade: reconnecting ? "poor" : gradeOf(rttMs), reconnecting };
}

/**
 * The native engine's playout figures, for the readout's details: they change with every stats
 * snapshot, so only the open details follow them.
 */
export function useNativePlayout(): Playout | null {
  const stats = useNativeVoiceStore((s) => s.stats);
  return stats
    ? {
        bufferMs: stats.playoutBufferMs,
        targetMs: stats.playoutTargetMs,
        underruns: stats.playoutUnderruns,
        concealedMs: stats.playoutConcealedMs,
      }
    : null;
}
