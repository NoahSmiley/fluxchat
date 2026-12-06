import { useEffect, useState } from "react";
import type { Room } from "livekit-client";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore, type NativeStats } from "@/stores/voice/native.js";

/**
 * How good the call's connection is: measured two ways, graded once, and shown in the same words
 * everywhere (the call header, the voice panel, their details). Voice runs in the native engine,
 * which reports its connection and how its playout buffer copes (the buffer deepens with jitter;
 * an underrun means audio arrived too late) but no network figures. The round trip comes from the
 * screen room's transport, the same path to the same server. The grade is the worse of the two.
 */

export type QualityGrade = "good" | "fair" | "poor" | "unknown";

const GRADE_LABELS: Record<QualityGrade, string> = {
  good: "Good",
  fair: "Fair",
  poor: "Poor",
  unknown: "Measuring",
};

/** Worse is higher; unknown is lowest, so a measurement not in yet never hides one that is. */
const SEVERITY: Record<QualityGrade, number> = { unknown: 0, good: 1, fair: 2, poor: 3 };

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
  /** The playout buffer's target, which follows the jitter of incoming audio, ms. */
  jitterMs: number | null;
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

/** The round trip's grade: good under 150 ms, poor over 300 ms; unknown with nothing measured. */
export function gradeOf(rttMs: number | null): QualityGrade {
  if (rttMs === null) return "unknown";
  if (rttMs > 300) return "poor";
  if (rttMs > 150) return "fair";
  return "good";
}

/** The playout target sits near 10 to 30 ms on a steady connection and deepens to 80 with jitter. */
const STEADY_JITTER_MS = 30;
const ROUGH_JITTER_MS = 60;

/**
 * The voice engine's grade: unknown while it connects; poor when the link is down or audio
 * arrived too late since the last report; otherwise by how deep jitter has pushed the buffer.
 */
export function voiceGrade(stats: NativeStats | null, newUnderruns: boolean): QualityGrade {
  if (!stats || stats.connection === null || stats.connection === "connecting") return "unknown";
  if (stats.connection !== "connected") return "poor";
  if (newUnderruns || stats.playoutTargetMs > ROUGH_JITTER_MS) return "poor";
  return stats.playoutTargetMs > STEADY_JITTER_MS ? "fair" : "good";
}

/** The worse of two grades. An unknown one doesn't count until both are unknown. */
export function worseOf(a: QualityGrade, b: QualityGrade): QualityGrade {
  return SEVERITY[b] > SEVERITY[a] ? b : a;
}

/** The call's quality in a word: "Good", "Poor", "Reconnecting". */
export function qualityLabel(quality: CallQuality): string {
  return quality.reconnecting ? "Reconnecting" : GRADE_LABELS[quality.grade];
}

/** The grade with the figures behind it: "Good connection: 24 ms round trip, 20 ms jitter buffer". */
export function qualityDetail({ grade, reconnecting, rttMs, jitterMs }: CallQuality): string {
  if (reconnecting) return "Reconnecting";
  if (grade === "unknown") return "Measuring the connection";
  const figures = [
    rttMs !== null ? `${Math.round(rttMs)} ms round trip` : null,
    jitterMs !== null ? `${Math.round(jitterMs)} ms jitter buffer` : null,
  ].filter((f) => f !== null);
  return `${GRADE_LABELS[grade]} connection${figures.length > 0 ? `: ${figures.join(", ")}` : ""}`;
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
 * The last round trip measured, by room: the header and the voice panel take turns on screen as
 * you move between views, and each starts from it rather than from nothing.
 */
let lastRoundTrip: { room: Room | null; rttMs: number | null } = { room: null, rttMs: null };

/** The round trip, polled every 2 s while in a call. A poll that measures what the last one did changes nothing. */
function useRoundTrip(room: Room | null, connected: boolean): number | null {
  const [rttMs, setRttMs] = useState<number | null>(() => (lastRoundTrip.room === room ? lastRoundTrip.rttMs : null));

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    const poll = async () => {
      const next = await sample(room);
      if (cancelled) return;
      lastRoundTrip = { room, rttMs: next };
      setRttMs(next);
    };
    void poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [room, connected]);

  return connected ? rttMs : null;
}

interface VoiceReading {
  grade: QualityGrade;
  reconnecting: boolean;
  jitterMs: number | null;
}

function voiceReading(stats: NativeStats | null, newUnderruns: boolean): VoiceReading {
  return {
    grade: voiceGrade(stats, newUnderruns),
    reconnecting: stats?.connection === "reconnecting",
    jitterMs: stats && stats.connection === "connected" ? Math.round(stats.playoutTargetMs) : null,
  };
}

const sameReading = (a: VoiceReading, b: VoiceReading) =>
  a.grade === b.grade && a.reconnecting === b.reconnecting && a.jitterMs === b.jitterMs;

/**
 * The voice engine's reading. It follows the engine's stats (2 Hz in a call) outside React, so
 * what shows it re-renders when the reading changes, not on every snapshot.
 */
function useVoiceReading(connected: boolean): VoiceReading {
  const [reading, setReading] = useState<VoiceReading>(() => voiceReading(useNativeVoiceStore.getState().stats, false));

  useEffect(() => {
    if (!connected) return;
    let lastUnderruns: number | null = null;
    const follow = (stats: NativeStats | null) => {
      let newUnderruns = false;
      if (stats) {
        newUnderruns = lastUnderruns !== null && stats.playoutUnderruns > lastUnderruns;
        lastUnderruns = stats.playoutUnderruns;
      }
      const next = voiceReading(stats, newUnderruns);
      setReading((current) => (sameReading(current, next) ? current : next));
    };
    follow(useNativeVoiceStore.getState().stats);
    return useNativeVoiceStore.subscribe((s, prev) => {
      if (s.stats !== prev.stats) follow(s.stats);
    });
  }, [connected]);

  return reading;
}

/** The connection of the call we are in: one grade from the round trip and the voice engine. */
export function useCallQuality(): CallQuality {
  const room = useVoiceStore((s) => s.screenRoom);
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  const rttMs = useRoundTrip(room, connected);
  const voice = useVoiceReading(connected);
  return {
    grade: worseOf(gradeOf(rttMs), voice.grade),
    reconnecting: voice.reconnecting,
    rttMs,
    jitterMs: voice.jitterMs,
  };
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
