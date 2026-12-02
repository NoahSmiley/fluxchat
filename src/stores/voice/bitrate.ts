import { Track, type Room } from "livekit-client";
import { dbg } from "@/lib/debug.js";

export const DEFAULT_BITRATE = 510_000;

const POLL_MS = 2000;
const MIN_BITRATE = 32_000;
const HIGH_LOSS_PERCENT = 5; // cut by 20%
const MODERATE_LOSS_PERCENT = 2; // cut by 10%
const LOW_LOSS_PERCENT = 1; // below this a poll counts as good
const GOOD_POLLS_PER_STEP_UP = 3; // then raise by 10%

/** Additive-increase / multiplicative-decrease bitrate control, capped at the channel bitrate. */
export class BitrateController {
  private goodPolls = 0;
  bitrate: number;

  constructor(private readonly ceiling: number) {
    this.bitrate = ceiling;
  }

  /** Feeds one packet-loss sample; returns the new bitrate when it changed. */
  next(lossPercent: number): number | null {
    const previous = this.bitrate;
    let target = previous;
    if (lossPercent > HIGH_LOSS_PERCENT) {
      target = previous * 0.8;
      this.goodPolls = 0;
    } else if (lossPercent > MODERATE_LOSS_PERCENT) {
      target = previous * 0.9;
      this.goodPolls = 0;
    } else if (lossPercent < LOW_LOSS_PERCENT) {
      if (++this.goodPolls >= GOOD_POLLS_PER_STEP_UP) {
        target = previous * 1.1;
        this.goodPolls = 0;
      }
    } else {
      this.goodPolls = 0;
    }
    this.bitrate = Math.max(MIN_BITRATE, Math.min(this.ceiling, Math.round(target)));
    return this.bitrate === previous ? null : this.bitrate;
  }
}

/** Caps the encoder bitrate of every local audio track. */
export function setAudioBitrate(room: Room, bitrate: number) {
  for (const publication of room.localParticipant.audioTrackPublications.values()) {
    const sender = publication.track?.sender;
    if (!sender) continue;
    const params = sender.getParameters();
    if (!params.encodings?.length) continue;
    params.encodings[0].maxBitrate = bitrate;
    sender.setParameters(params).catch((e) => dbg("voice", "setParameters failed", e));
  }
}

interface RemoteInboundRtpStats {
  type: string;
  kind?: string;
  fractionLost?: number;
}

/** Microphone packet loss on the way to the SFU over its last receiver report, in percent. */
export async function uplinkPacketLoss(room: Room): Promise<number | null> {
  const sender = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track?.sender;
  if (!sender) return null;
  const report = await sender.getStats();
  for (const stats of report.values() as Iterable<RemoteInboundRtpStats>) {
    if (stats.type === "remote-inbound-rtp" && typeof stats.fractionLost === "number") {
      return stats.fractionLost * 100;
    }
  }
  return null;
}

/** Steers the mic bitrate by uplink loss until the returned function is called. */
export function startAdaptiveBitrate(room: Room, ceiling: number): () => void {
  const controller = new BitrateController(ceiling);
  const timer = setInterval(async () => {
    const loss = await uplinkPacketLoss(room).catch(() => null);
    if (loss === null) return;
    const bitrate = controller.next(loss);
    if (bitrate === null) return;
    dbg("voice", `adaptive bitrate ${bitrate} (uplink loss ${loss.toFixed(1)}%)`);
    setAudioBitrate(room, bitrate);
  }, POLL_MS);
  return () => clearInterval(timer);
}
