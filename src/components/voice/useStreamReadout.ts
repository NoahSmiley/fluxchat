import { useEffect, useRef, useState } from "react";
import type { Room } from "livekit-client";
import { dbg } from "@/lib/debug.js";
import {
  formatReceived, parseTarget, RECEIVED_ATTRIBUTE, TARGET_ATTRIBUTE, type StreamTarget,
} from "@/stores/voice/stream-report.js";
import type { VideoStats } from "./useVideoStats.js";

/** How often a viewer tells the room what it gets of the stream it watches. */
const REPORT_MS = 4000;
/** How often the streamer's target is read again (it changes only with a new stream). */
const TARGET_MS = 2000;

/**
 * A watched stream's readout beyond the video itself (stores/voice/stream-report.ts): the target
 * its streamer's app says it has (`flux.stream`), to show beside what is measured here, and what
 * this viewer gets of it, told to the room (`flux.received`) every few seconds for the streamer's
 * details, and taken back when it stops showing. `room`: the window's screen room, or the pop-out's
 * own connection.
 */
export function useStreamReadout(room: Room | null, sharerId: string | null, stats: VideoStats | null): StreamTarget | null {
  const [target, setTarget] = useState<StreamTarget | null>(null);
  const latest = useRef(stats);
  useEffect(() => {
    latest.current = stats;
  }, [stats]);

  useEffect(() => {
    if (!sharerId) return;
    const read = () => {
      const value = room?.remoteParticipants.get(sharerId)?.attributes?.[TARGET_ATTRIBUTE];
      const next = parseTarget(value);
      setTarget((prev) => (prev && next && formatTargetKey(prev) === formatTargetKey(next) ? prev : next));
    };
    read();
    const timer = setInterval(read, TARGET_MS);
    return () => clearInterval(timer);
  }, [room, sharerId]);

  useEffect(() => {
    let told = "";
    const tell = (value: string) => {
      const local = room?.localParticipant;
      if (!local || value === told) return;
      told = value;
      local.setAttributes({ [RECEIVED_ATTRIBUTE]: value }).catch((e: unknown) => dbg("voice", "Telling the room what we receive failed", e));
    };
    const timer = setInterval(() => {
      const s = latest.current;
      if (s) tell(formatReceived({ fps: s.fps, width: s.width, height: s.height, lossPercent: s.lostPercent ?? 0, freezes: s.freezes ?? 0 }));
    }, REPORT_MS);
    return () => {
      clearInterval(timer);
      if (told) tell("");
    };
  }, [room]);

  return target;
}

const formatTargetKey = (t: StreamTarget) => `${t.width}x${t.height}@${t.fps}`;
