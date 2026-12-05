import { useEffect, useState } from "react";
import { Track, type Room } from "livekit-client";
import { useVoiceStore } from "@/stores/voice/index.js";
import { isNativeVoice, useNativeVoiceStore } from "@/stores/voice/native.js";

/**
 * How good the call's connection is, measured: round trip to the voice server, and the loss and
 * jitter the server reports on our microphone. In a browser these come from the voice room's
 * WebRTC stats. In the desktop app voice runs in the native engine, which reports its playout
 * buffer but no network figures, so the round trip comes from the screen room's transport (the
 * same path to the same server) and loss stays unknown.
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
  /** Packet loss on our microphone's way to the server, percent. */
  lossPercent: number | null;
  /** Jitter the server measures on our microphone, ms. */
  jitterMs: number | null;
}

const POLL_MS = 2000;

interface StatsEntry {
  type: string;
  kind?: string;
  nominated?: boolean;
  state?: string;
  currentRoundTripTime?: number;
  fractionLost?: number;
  roundTripTime?: number;
  jitter?: number;
}

interface TransportFigures {
  rttMs: number | null;
  lossPercent: number | null;
  jitterMs: number | null;
}

/** Round trip, audio loss and jitter from one WebRTC stats report. */
export function readTransport(entries: Iterable<StatsEntry>): TransportFigures {
  let pairRtt: number | null = null;
  let reportRtt: number | null = null;
  let loss: number | null = null;
  let jitter: number | null = null;
  for (const s of entries) {
    if (s.type === "candidate-pair" && (s.nominated || s.state === "succeeded") && typeof s.currentRoundTripTime === "number") {
      pairRtt = s.currentRoundTripTime * 1000;
    } else if (s.type === "remote-inbound-rtp" && (s.kind ?? "audio") === "audio") {
      if (typeof s.fractionLost === "number") loss = s.fractionLost * 100;
      if (typeof s.roundTripTime === "number") reportRtt = s.roundTripTime * 1000;
      if (typeof s.jitter === "number") jitter = s.jitter * 1000;
    }
  }
  return { rttMs: pairRtt ?? reportRtt, lossPercent: loss, jitterMs: jitter };
}

/** good under 150 ms and 2% loss, poor over 300 ms or 5%; unknown with nothing measured. */
export function gradeOf(rttMs: number | null, lossPercent: number | null): QualityGrade {
  if (rttMs === null && lossPercent === null) return "unknown";
  const rtt = rttMs ?? 0;
  const loss = lossPercent ?? 0;
  if (rtt > 300 || loss > 5) return "poor";
  if (rtt > 150 || loss > 2) return "fair";
  return "good";
}

interface StatsSource {
  getStats(): Promise<RTCStatsReport | Map<string, unknown>>;
}

/** The microphone's sender, or failing that the room's transport. */
function statsSource(room: Room, withMicrophone: boolean): StatsSource | null {
  if (withMicrophone) {
    const sender = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track?.sender;
    if (sender) return sender;
  }
  const transports = room.engine?.pcManager;
  return transports?.subscriber ?? transports?.publisher ?? null;
}

async function sample(room: Room | null, withMicrophone: boolean): Promise<TransportFigures> {
  const source = room ? statsSource(room, withMicrophone) : null;
  if (!source) return { rttMs: null, lossPercent: null, jitterMs: null };
  try {
    const report = await source.getStats();
    return readTransport(report.values() as Iterable<StatsEntry>);
  } catch {
    return { rttMs: null, lossPercent: null, jitterMs: null };
  }
}

const UNKNOWN: TransportFigures = { rttMs: null, lossPercent: null, jitterMs: null };

const sameFigures = (a: TransportFigures, b: TransportFigures) =>
  a.rttMs === b.rttMs && a.lossPercent === b.lossPercent && a.jitterMs === b.jitterMs;

/**
 * The connection figures for the call we are in, refreshed every 2 s. A poll that measures what
 * the last one did changes nothing, so the readout re-renders only when its figures move.
 */
export function useCallQuality(): CallQuality {
  const native = isNativeVoice();
  const room = useVoiceStore((s) => (native ? s.screenRoom : s.room));
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  const nativeReconnecting = useNativeVoiceStore((s) => native && s.stats?.connection === "reconnecting");
  const [figures, setFigures] = useState<TransportFigures>(UNKNOWN);
  const [roomReconnecting, setRoomReconnecting] = useState(false);

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    const poll = async () => {
      const next = await sample(room, !native);
      if (cancelled) return;
      setFigures((current) => (sameFigures(current, next) ? current : next));
      setRoomReconnecting(!native && !!room && String(room.state).toLowerCase().includes("reconnecting"));
    };
    void poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [room, connected, native]);

  const reconnecting = native ? nativeReconnecting : roomReconnecting;
  return {
    ...figures,
    grade: reconnecting ? "poor" : gradeOf(figures.rttMs, figures.lossPercent),
    reconnecting,
  };
}

/**
 * The native engine's playout figures (desktop app only), for the readout's details: they change
 * with every stats snapshot, so only the open details follow them.
 */
export function useNativePlayout(): Playout | null {
  const native = isNativeVoice();
  const stats = useNativeVoiceStore((s) => (native ? s.stats : null));
  return stats
    ? {
        bufferMs: stats.playoutBufferMs,
        targetMs: stats.playoutTargetMs,
        underruns: stats.playoutUnderruns,
        concealedMs: stats.playoutConcealedMs,
      }
    : null;
}
