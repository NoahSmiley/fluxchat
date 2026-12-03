import { dbg } from "@/lib/debug.js";

/**
 * Screen share plays out as soon as it is decoded (docs/STREAMING.md, "Latency"): the receive
 * jitter buffer holds only what the network's jitter needs, with no extra target. Its audio gets
 * the same, so the two stay together (the screen room syncs a sharer's video and audio, and the
 * slower of the two sets the pace). Chromium and WebView2 take `jitterBufferTarget`; WebKit
 * doesn't have it yet and keeps its own.
 */
export function playScreenShareAtOnce(track: { receiver?: RTCRtpReceiver }): void {
  const receiver = track.receiver;
  if (!receiver || !("jitterBufferTarget" in receiver)) return;
  try {
    receiver.jitterBufferTarget = 0;
  } catch (e) {
    dbg("voice", "Screen share jitter buffer target not taken", e);
  }
}
