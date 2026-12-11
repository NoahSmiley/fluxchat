/**
 * Which stream codecs this webview decodes in hardware, for the native stream's codec choice
 * (docs/STREAMING.md, "Codec choice"; reported to the screen room by `reportDecoders`).
 *
 * A codec counts when WebRTC offers to receive it (`RTCRtpReceiver.getCapabilities`) and, for
 * AV1 and HEVC, the media stack says it decodes it power-efficiently, that is in hardware
 * (`navigator.mediaCapabilities.decodingInfo` with type "webrtc"). H.264 counts whenever it is
 * offered: every client decodes it, so it stays the floor.
 *
 * Measured on macOS 26.4 (M4 Pro), in a WKWebView like the desktop app's: H.265 is offered and
 * hardware decoded (a WebRTC loopback decoded 1280x720 HEVC at full rate), AV1 is offered but
 * decoded in software (not power-efficient), so a Mac viewer reports "hevc,h264". Chromium
 * builds without HEVC (headless shell, WebView2 by default) report "h264", plus "av1" with a
 * hardware AV1 decoder.
 */
import type { Room } from "livekit-client";
import { dbg } from "@/lib/debug.js";
import type { NativeStreamCodec } from "./native.js";
import { CODEC_PREFERENCE, DECODE_ATTRIBUTE, formatDecodeAttribute } from "./codec-choice.js";
import { SUBSCRIBES_ATTRIBUTE, SUBSCRIBES_WATCHED } from "./watching.js";

const RECEIVE_MIME: Record<NativeStreamCodec, string> = { av1: "video/av1", hevc: "video/h265", h264: "video/h264" };

/** decodingInfo content types (type "webrtc" takes WebRTC mime types). */
const CONTENT_TYPE: Record<NativeStreamCodec, string> = {
  av1: "video/AV1",
  hevc: "video/H265",
  h264: "video/H264;profile-level-id=42e01f;packetization-mode=1",
};

export interface DecodeEnvironment {
  /** Lowercased mime types WebRTC receives; null without WebRTC. */
  receiveMimeTypes(): string[] | null;
  decodingInfo(contentType: string): Promise<{ supported: boolean; powerEfficient: boolean }>;
}

function browserEnvironment(): DecodeEnvironment {
  return {
    receiveMimeTypes: () => {
      const caps = typeof RTCRtpReceiver !== "undefined" ? RTCRtpReceiver.getCapabilities?.("video") : null;
      return caps ? caps.codecs.map((c) => c.mimeType.toLowerCase()) : null;
    },
    decodingInfo: (contentType) => navigator.mediaCapabilities.decodingInfo({
      type: "webrtc",
      video: { contentType, width: 1920, height: 1080, framerate: 60, bitrate: 12_000_000 },
    }),
  };
}

/** The stream codecs `env` decodes in hardware, best first. */
export async function decodableStreamCodecs(env: DecodeEnvironment = browserEnvironment()): Promise<NativeStreamCodec[]> {
  const offered = env.receiveMimeTypes();
  if (!offered) return ["h264"];
  const out: NativeStreamCodec[] = [];
  for (const codec of CODEC_PREFERENCE) {
    if (!offered.includes(RECEIVE_MIME[codec])) continue;
    if (codec === "h264") {
      out.push(codec);
      continue;
    }
    const info = await env.decodingInfo(CONTENT_TYPE[codec]).catch(() => null);
    if (info?.supported && info.powerEfficient) out.push(codec);
  }
  return out;
}

let local: Promise<NativeStreamCodec[]> | null = null;

/** This webview's codecs, measured once. */
function localDecoders(): Promise<NativeStreamCodec[]> {
  local ??= decodableStreamCodecs().catch((e: unknown) => {
    dbg("voice", "Measuring the video decoders failed; reporting H.264 only", e);
    return ["h264"];
  });
  return local;
}

/**
 * Tells a screen room what this client decodes, for the streamers' codec choice, and that it
 * receives only the stream it watches, for their count of copies (watching.ts).
 */
export async function reportDecoders(room: Room): Promise<void> {
  try {
    const codecs = await localDecoders();
    await room.localParticipant.setAttributes({
      [DECODE_ATTRIBUTE]: formatDecodeAttribute(codecs),
      [SUBSCRIBES_ATTRIBUTE]: SUBSCRIBES_WATCHED,
    });
  } catch (e) {
    dbg("voice", "Reporting the video decoders failed; streamers will send H.264", e);
  }
}
