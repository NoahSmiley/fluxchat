import { useEffect, useRef, useState } from "react";
import { ConnectionState, ParticipantEvent, RoomEvent, Track, type Room } from "livekit-client";
import { useVoiceStore } from "@/stores/voice/index.js";
import { isNativeVoice, useNativeVoiceStore, type NativeStats } from "@/stores/voice/native.js";

export type ConnectionQuality = "excellent" | "good" | "poor" | "lost" | "unknown";

/** What the voice connection measures right now. */
export interface ConnectionReading {
  quality: ConnectionQuality;
  /** Round trip to the voice server, when this client measures it (the browser does). */
  latencyMs: number | null;
  reconnecting: boolean;
  /** The measurements behind it, for a tooltip: "Round trip 24 ms". */
  detail: string;
}

const POLL_MS = 2000;
/** The native playout buffer's target follows the jitter of incoming audio (10 to 80 ms). */
const STEADY_JITTER_MS = 30;
const ROUGH_JITTER_MS = 60;

const QUALITY_LABELS: Record<ConnectionQuality, string> = {
  excellent: "Excellent",
  good: "Good",
  poor: "Poor",
  lost: "Lost",
  unknown: "Measuring",
};

export const qualityLabel = (quality: ConnectionQuality) => QUALITY_LABELS[quality];

interface RtcStat {
  type: string;
  nominated?: boolean;
  roundTripTime?: number;
  currentRoundTripTime?: number;
}

/** Round trip from the microphone's RTCP reports, else the ICE pair, else the signal ping. */
async function measureRtt(room: Room): Promise<number | null> {
  const sender = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track?.sender;
  if (sender) {
    const report = await sender.getStats();
    let pair: number | null = null;
    for (const stat of report.values() as Iterable<RtcStat>) {
      if (stat.type === "remote-inbound-rtp" && typeof stat.roundTripTime === "number" && stat.roundTripTime > 0) {
        return stat.roundTripTime * 1000;
      }
      if (stat.type === "candidate-pair" && stat.nominated && typeof stat.currentRoundTripTime === "number") {
        pair = stat.currentRoundTripTime * 1000;
      }
    }
    if (pair !== null) return pair;
  }
  const signal = room.engine?.client?.rtt;
  return typeof signal === "number" && signal > 0 ? signal : null;
}

/** LiveKit's own grade for the local connection (it reports one every few seconds). */
function useWebReading(room: Room | null): ConnectionReading | null {
  const [quality, setQuality] = useState<ConnectionQuality>("unknown");
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [reconnecting, setReconnecting] = useState(false);

  useEffect(() => {
    if (!room) return;
    const local = room.localParticipant;
    const readQuality = () => setQuality((local.connectionQuality as ConnectionQuality | undefined) ?? "unknown");
    const onReconnecting = () => setReconnecting(true);
    const onReconnected = () => setReconnecting(false);
    readQuality();
    setReconnecting(room.state === ConnectionState.Reconnecting || room.state === ConnectionState.SignalReconnecting);
    local.on(ParticipantEvent.ConnectionQualityChanged, readQuality);
    room.on(RoomEvent.Reconnecting, onReconnecting).on(RoomEvent.Reconnected, onReconnected);

    let cancelled = false;
    const poll = () => measureRtt(room).then((ms) => { if (!cancelled) setLatencyMs(ms); }, () => {});
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
      local.off(ParticipantEvent.ConnectionQualityChanged, readQuality);
      room.off(RoomEvent.Reconnecting, onReconnecting).off(RoomEvent.Reconnected, onReconnected);
    };
  }, [room]);

  if (!room) return null;
  const shown = reconnecting ? "lost" : quality;
  const detail = [
    `Connection ${QUALITY_LABELS[shown].toLowerCase()}`,
    latencyMs !== null ? `round trip ${Math.round(latencyMs)} ms` : null,
  ].filter(Boolean).join(", ");
  return { quality: shown, latencyMs, reconnecting, detail };
}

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

function useNativeReading(enabled: boolean): ConnectionReading | null {
  const stats = useNativeVoiceStore((s) => (enabled ? s.stats : null));
  const lastUnderruns = useRef<number | null>(null);
  const [newUnderruns, setNewUnderruns] = useState(false);

  useEffect(() => {
    if (!stats) return;
    const previous = lastUnderruns.current;
    lastUnderruns.current = stats.playoutUnderruns;
    setNewUnderruns(previous !== null && stats.playoutUnderruns > previous);
  }, [stats]);

  if (!enabled) return null;
  const quality = nativeQuality(stats, newUnderruns);
  const detail = stats
    ? `Connection ${QUALITY_LABELS[quality].toLowerCase()}, jitter buffer ${Math.round(stats.playoutTargetMs)} ms`
    : "Measuring the connection";
  return { quality, latencyMs: null, reconnecting: stats?.connection === "reconnecting", detail };
}

/** The live connection's quality and, where measured, its round trip; null when not in voice. */
export function useConnectionQuality(): ConnectionReading | null {
  const room = useVoiceStore((s) => s.room);
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  const native = connected && isNativeVoice();
  const web = useWebReading(native ? null : room);
  const nativeReading = useNativeReading(native);
  if (!connected) return null;
  return nativeReading ?? web ?? { quality: "unknown", latencyMs: null, reconnecting: false, detail: "Measuring the connection" };
}
