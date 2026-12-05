/**
 * Which codec the native stream sends (docs/STREAMING.md, "Codec choice"): the best one this
 * computer encodes in hardware that every current viewer decodes in hardware: HEVC, then H.264,
 * which every client decodes and which is therefore the floor. Not AV1 (see `STREAMABLE`).
 *
 * Every client in a screen room says what it decodes in a participant attribute
 * (`flux.decode`: "av1,hevc,h264", see `decode-caps.ts`). A viewer that hasn't said (an older
 * build, the iOS app, or one whose attribute is still on its way) counts as H.264 only, so
 * nobody is ever sent a codec they can't show.
 */
import type { NativeStreamCodec } from "./native.js";
import { isStreamIdentity } from "./stream-identity.js";

/** Best first. */
export const CODEC_PREFERENCE: readonly NativeStreamCodec[] = ["av1", "hevc", "h264"];

/**
 * What a stream can be sent in, best first. Not AV1: streams are end-to-end encrypted, and no
 * viewer can decrypt an AV1 stream (docs/STREAMING.md, "Codec choice"). The server half has a
 * fix: LiveKit finds keyframes by reading the payload, which an AV1 frame encrypted whole hides,
 * but given the dependency descriptor header extension it forwards by that instead. The viewers
 * then still drop every frame: livekit-client's E2EE worker refuses AV1 ("not yet supported for
 * end to end encryption"), and WebRTC's AV1 packetization rewrites an encrypted frame on the way,
 * so the native frame cryptor fails to decrypt it too. Viewers still report AV1 decoding, so
 * this is the one place to change if that is ever solved.
 */
const STREAMABLE: readonly NativeStreamCodec[] = CODEC_PREFERENCE.filter((c) => c !== "av1");

/** The participant attribute a screen room member lists its hardware decoders in. */
export const DECODE_ATTRIBUTE = "flux.decode";

/** What a viewer who hasn't said is sent. */
const BASELINE: readonly NativeStreamCodec[] = ["h264"];

export function formatDecodeAttribute(codecs: readonly NativeStreamCodec[]): string {
  return CODEC_PREFERENCE.filter((c) => codecs.includes(c)).join(",");
}

/** The codecs an attribute lists; null when there is no attribute. */
export function parseDecodeAttribute(value: string | undefined): NativeStreamCodec[] | null {
  if (value === undefined) return null;
  const listed = value.split(",").map((s) => s.trim().toLowerCase());
  return CODEC_PREFERENCE.filter((c) => listed.includes(c));
}

/**
 * The best streamable codec in `encodable` that every viewer decodes (`null`: hasn't said, so
 * H.264). With nobody watching, the best this computer encodes.
 */
export function chooseStreamCodec(
  encodable: readonly NativeStreamCodec[],
  viewers: readonly (readonly NativeStreamCodec[] | null)[],
): NativeStreamCodec {
  for (const codec of STREAMABLE) {
    if (!encodable.includes(codec)) continue;
    if (viewers.every((decodes) => (decodes ?? BASELINE).includes(codec))) return codec;
  }
  return "h264";
}

interface ScreenRoomMember {
  identity: string;
  attributes?: Readonly<Record<string, string>>;
}

/**
 * What each viewer of our stream decodes, from the screen room's remote participants: everyone
 * but native stream publishers, which subscribe to nothing. Our own webview is the room's local
 * participant and doesn't watch our stream; our own pop-out (`<userId>-viewer`) does, and counts.
 */
export function viewerDecoders(remotes: Iterable<ScreenRoomMember>): (NativeStreamCodec[] | null)[] {
  const out: (NativeStreamCodec[] | null)[] = [];
  for (const p of remotes) {
    if (isStreamIdentity(p.identity)) continue;
    out.push(parseDecodeAttribute(p.attributes?.[DECODE_ATTRIBUTE]));
  }
  return out;
}

const CODEC_NAMES: Record<NativeStreamCodec, string> = { av1: "AV1", hevc: "HEVC", h264: "H.264" };

/** "HEVC", "H.264", "AV1"; anything else as given. */
export function codecName(codec: string): string {
  return CODEC_NAMES[codec.toLowerCase() as NativeStreamCodec] ?? codec;
}

/** The codec in a WebRTC mime type (`video/H265`), as a stream codec. */
export function codecOfMime(mime: string | undefined): NativeStreamCodec | null {
  switch (mime?.toLowerCase()) {
    case "video/av1": return "av1";
    case "video/h265": return "hevc";
    case "video/h264": return "h264";
    default: return null;
  }
}
