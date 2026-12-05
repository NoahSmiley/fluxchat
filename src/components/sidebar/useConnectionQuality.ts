import { useEffect, useState } from "react";
import { ConnectionState, ParticipantEvent, RoomEvent, Track, type Room } from "livekit-client";
import { useVoiceStore } from "@/stores/voice/index.js";
import { isNativeVoice, useNativeVoiceStore, type NativeStats } from "@/stores/voice/native.js";

export type ConnectionQuality = "excellent" | "good" | "poor" | "lost" | "unknown";

/** What the voice connection measures right now. */
export interface ConnectionReading {
  quality: ConnectionQuality;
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
  return { quality: shown, reconnecting, detail };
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

function nativeReading(stats: NativeStats | null, newUnderruns: boolean): ConnectionReading {
  const quality = nativeQuality(stats, newUnderruns);
  const detail = stats
    ? `Connection ${QUALITY_LABELS[quality].toLowerCase()}, jitter buffer ${Math.round(stats.playoutTargetMs)} ms`
    : "Measuring the connection";
  return { quality, reconnecting: stats?.connection === "reconnecting", detail };
}

const sameReading = (a: ConnectionReading, b: ConnectionReading) =>
  a.quality === b.quality && a.reconnecting === b.reconnecting && a.detail === b.detail;

/**
 * The engine's reading, followed from its stats (2 Hz in a call) outside React: the panel
 * re-renders when what it shows changes, not on every snapshot.
 */
function useNativeReading(enabled: boolean): ConnectionReading | null {
  const [reading, setReading] = useState<ConnectionReading>(() => nativeReading(useNativeVoiceStore.getState().stats, false));

  useEffect(() => {
    if (!enabled) return;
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
  }, [enabled]);

  return enabled ? reading : null;
}

/** The live connection's quality and, where measured, its round trip; null when not in voice. */
export function useConnectionQuality(): ConnectionReading | null {
  const room = useVoiceStore((s) => s.room);
  const connected = useVoiceStore((s) => !!s.connectedChannelId);
  const native = connected && isNativeVoice();
  const web = useWebReading(native ? null : room);
  const nativeReading = useNativeReading(native);
  if (!connected) return null;
  return nativeReading ?? web ?? { quality: "unknown", reconnecting: false, detail: "Measuring the connection" };
}
