# Streaming (screen share)

Goal: the best stream quality a connection can carry, with as little latency as possible, and
no frame ever lost to capture or encoding. When the network can't carry the stream, give up
sharpness (bitrate, then resolution) before frames. Same on macOS and Windows.

It follows the usual shape of low-latency game streaming: native capture straight off the GPU,
the platform's hardware encoders driven directly with low-latency rate control, the best codec
every viewer can decode, and WebRTC only for transport, bandwidth estimation and encryption.

## Pipeline

```
capture (GPU surface, display's own rate)  ->  hardware encoder (own thread, low latency)
   ->  encoded access units  ->  LiveKit encoded source (packetize, pace, BWE, NACK/FEC)
   ->  frame encryption (docs/E2EE.md, purpose "screen")  ->  SFU  ->  viewers decode in hardware
```

- `crates/flux-stream`: capture and encoding only, with no LiveKit dependency, so the Windows
  half type-checks from a Mac (`cargo check --target x86_64-pc-windows-msvc -p flux-stream`).
  The platform-neutral contract is in `crates/flux-stream/src/lib.rs`.
- `crates/flux-voice`: publishes the encoded frames into the screen room with
  `NativeVideoSource::new_encoded` and `capture_encoded_frame`, follows
  `take_rate_control_request` (the bitrate and frame rate the network allows) and
  `take_keyframe_request`, and publishes the stream's audio as the screen share audio track.
- The desktop app's webview keeps viewing (hardware decode in WebKit / WebView2); a browser
  still shares through `getDisplayMedia` as before.

## Capture

| | macOS | Windows |
| --- | --- | --- |
| Video | ScreenCaptureKit (`SCStream`), IOSurface-backed `CVPixelBuffer`, NV12 or BGRA, at the display's refresh rate | Windows.Graphics.Capture, `ID3D11Texture2D` on the encoder's D3D11 device; DXGI Desktop Duplication as the fallback |
| Targets | displays, windows, applications | monitors, windows |
| Audio | ScreenCaptureKit app audio, excluding Flux's own process | WASAPI process loopback (Windows 10 2004+), excluding Flux's own process |
| Cursor | captured by the system | captured by the system |

Frames stay on the GPU from capture to encoder: no CPU copies, no colour conversion on the CPU.
Capture runs on its own high-priority thread. A still screen produces no new frames (the system
only delivers changes); the pipeline then repeats the last frame at a low rate so viewers who
join get a picture ("zero hertz").

## Encoding

| | macOS | Windows |
| --- | --- | --- |
| API | VideoToolbox (`VTCompressionSession`) | Media Foundation hardware MFTs (NVIDIA, AMD, Intel), with NVENC used directly where present |
| Codecs | AV1 (on chips with a hardware AV1 encoder), HEVC, H.264 | AV1, HEVC, H.264, as the GPU offers |
| Low latency | `RealTime`, no frame reordering, `MaxFrameDelayCount` 0; H.264 with `EnableLowLatencyRateControl`, HEVC in the normal mode with speed priority and a hard data rate limit (below) | `CODECAPI_AVLowLatencyMode`, no B-frames, CBR/low-delay VBR; NVENC ultra-low-latency tuning |

- No B-frames, one frame in, one access unit out, as soon as it's ready. Up to two frames are
  in the encoder at once: Apple's engines encode two at the same time, so a frame's own time in
  the encoder stays the same while twice as many get through.
- macOS, measured on an M4 Pro with `crates/flux-stream/examples/vt_bench.rs`: HEVC in the
  normal mode with speed priority takes 4.9 ms per 2560 x 1440 frame and 9.2 ms at 3456 x 2234,
  half the low-latency mode's 8.4 and 19.4 ms, and with a data rate limit of 1.5x the target over
  a quarter second it follows a falling target within a second (30 to 4 Mbps: 3.8, 4.2, 3.9
  Mbps the next seconds) while spending only what the content needs below it. H.264 is no
  faster in that mode and overshoots a low target two to four times, so it keeps the
  low-latency rate control (2x over a second), which holds the target by dropping frames.
- Keyframes only when asked (a viewer joins or loses packets) plus a long safety interval; a
  keyframe carries its parameter sets (SPS/PPS/VPS, or the AV1 sequence header). Viewers' requests
  are served at most every 250 ms (viewers joining together get one keyframe, not one each);
  a broken reference chain (frames WebRTC dropped before the pass-through) is served at once.
- Bitstream out: H.264 and HEVC as Annex B access units; AV1 as a temporal unit of OBUs.
- Bitrate and frame rate follow the network's estimate as it changes, without resetting the
  encoder. Below the floor for the current resolution the encoder steps down a resolution rung
  (a keyframe), but only for a sustained shortfall: not in the first 4 s while the estimator
  settles (unless under half the floor for 2.5 s), after 2 s under the floor or 1 s under half
  of it, and frames the encoder drops count only outside 2 s after a keyframe and when there
  are three in a second or drops two seconds running. It steps back up once the estimate has
  held 1.15x the bigger rung's floor for 2 s. The encoder's speed counts as throughput: a rung
  is too big only when frames are lost to the encoder being full.
- Software encoding is never used for screen share in the desktop app.

## Quality

| Preset | Resolution | Frame rate | Starting bitrate |
| --- | --- | --- | --- |
| Source | the display's own (up to 4K) | the display's refresh (up to 144) | per resolution and rate |
| 1440p | 2560 x 1440 | 60 / 120 | 20 / 30 Mbps |
| 1080p | 1920 x 1080 | 60 / 120 | 12 / 18 Mbps |
| 720p | 1280 x 720 | 60 | 6 Mbps |

Two modes: **Motion** (games, video: hold the frame rate, give up resolution first) and
**Detail** (text, code: hold resolution, give up frame rate first).

The starting rung is the largest the encoder sustains at the frame rate, from its throughput
with two frames in flight (measured once per run, about a second). On an M4 Pro, Source at
3456 x 2234 holds 60 fps in HEVC (9.2 ms per frame, 2x headroom) and in H.264 (the engine's
limit, about 62 fps), and 2560 x 1440 holds 120 fps in both.

### Quality levels (simulcast)

`StreamRequest::layers` (2 or 3; 1 by default) also streams smaller copies: about 1080p and
720p under a larger stream, 720p and 360p under 1080p. Every capture goes to one encoder session
per layer (VideoToolbox scales the same surface on the GPU), and the layers of a capture go to
WebRTC together as one access unit; the pass-through encoder (webrtc-sys) sends each layer as
its own simulcast stream, takes each layer's share of the estimate from WebRTC's allocation,
forwards keyframe requests per layer, and a layer WebRTC pauses (dynacast: no viewer takes it;
or the uplink carries only the lower ones) is not encoded at all. The server gives each viewer
the layer their connection takes. Without `layers` the single-layer path (with its resolution
ladder) is unchanged.

## Codec choice

Every client reports what it can decode in hardware (AV1, HEVC, H.264). The streamer uses the
best codec that it can encode in hardware and every current viewer can decode: HEVC, then H.264.
If a viewer joins who can't decode the current codec, the stream switches (a new keyframe in the
new codec), never leaving a viewer with a black tile.

Not AV1, although encoders and viewers support it: streams are end-to-end encrypted, and LiveKit
finds keyframes by reading the payload. H.264 and HEVC keep their NAL headers in the clear; an AV1
frame is encrypted whole, so the server never sees a keyframe, never starts forwarding to a
viewer, and keeps asking the streamer for one ("sending PLI for layer lock"). Measured Windows
(NVENC AV1) to a Mac viewer: no frames forwarded, about 1.5 keyframe requests a second, and the
encoder stepping down a size under the stream of keyframes. `STREAMABLE` in `codec-choice.ts`
leaves it out.

How it is reported (`src/stores/voice/decode-caps.ts`, `codec-choice.ts`): every screen room member
(the webview and the pop-out) sets the participant attribute `flux.decode` (`"hevc,h264"`). A
codec counts when `RTCRtpReceiver.getCapabilities("video")` offers it and, for AV1 and HEVC,
`navigator.mediaCapabilities.decodingInfo` (type `webrtc`) says it decodes it power-efficiently.
H.264 counts whenever offered; a member without the attribute counts as H.264 only. The streamer
follows joins, leaves and attribute changes and calls `stream_set_codec` after they settle (800 ms).

Measured on macOS 26.4 (M4 Pro) in a WKWebView like the desktop app's: HEVC is offered and decoded
in hardware (a WebRTC loopback and the engine's own HEVC stream through LiveKit, end-to-end
encrypted, both decode at full rate); AV1 is offered but decoded in software, so a Mac reports
`hevc,h264`. Headless Chromium has no HEVC and gets no frames from an HEVC stream at all, which is
why a viewer that hasn't reported is sent H.264. WebKit has no `jitterBufferTarget`; it held about
16 to 32 ms of jitter buffer where Chromium, with the target at 0, held about 18.

## Latency

Target: under 100 ms glass to glass on a home network. Budget: capture under one frame, encode
under 8 ms per frame at 1440p60, network, a receive jitter buffer kept near zero, hardware
decode, display.

The server sends the playout-delay extension at 0/0 (`livekit-server/livekit.yaml`,
`room.playout_delay`): viewers render as soon as they decode, with no jitter buffer padding
(WebKit has no `jitterBufferTarget` and otherwise holds 16-32 ms). It costs no frames under
loss: frames waiting for a retransmission are shown late, not dropped (harness at 1440p60
H.264: 0 frames missing at 2%, 5% and burst loss, latency the same as without the extension
or with a 0-100 ms one).

## Loss

- Retransmission on its own stream (RTX), negotiated both ways: the server lists `video/rtx`
  (without it LiveKit negotiates none) and the publisher keeps `rtx` in its codec preferences
  (LiveKit's SDK offers only the chosen codec; webrtc-sys adds RTX back). Without RTX the
  pacer's padding goes out on the media stream; a lost padding packet is a gap nothing can
  repair, and every viewer holds all later frames until it asks for a keyframe after 3 s.
- LiveKit asks the publisher to resend a lost packet 20 ms after the gap at the earliest; frames
  waiting for it are late by about that (p95 about 50 ms at 2% loss at 1440p60).

## Start of stream

- libwebrtc caps every bandwidth probe at 5 Mbps unless the transport has a max bitrate, and a
  probe's result replaces the estimate: a stream that started at 18 Mbps fell to 5.3 Mbps within
  a second and climbed back at 0.5 Mbps/s. The stream sets the max (`x-google-max-bitrate`, 1.3x
  its video bitrate plus 0.5 Mbps) on every answer while it runs.
- It starts at a third of its bitrate: the first probes (3x and 6x the start) find what the link
  carries within about 100 ms, and the first keyframes on a slow link are a third the size.
- An ICE route change resets the estimator to the lower of the start and its current estimate
  (`WebRTC-Bwe-SafeResetOnRouteChange`), not back above a slow link.
- The congestion window lowers the encoder's target instead of dropping frames before it
  (`WebRTC-CongestionWindow` `DropFrame:false`): a dropped pre-encoded frame breaks the
  reference chain and costs a keyframe, which a congested link can least afford.

## Measured, not assumed

`crates/flux-stream` ships a synthetic source that stamps a frame counter and capture time into
every frame, and the interop harness decodes them on the receiving side. It reports glass-to-glass
latency, frames lost (and where: capture, encode, network, decode), and quality against the
source. Changes to the pipeline are judged by these numbers.

`crates/flux-voice/examples/stream_e2e.rs` (`--features harness`) also simulates the network in
webrtc-sys (`FLUX_NET_SIM`): random or bursty (Gilbert-Elliott) loss on the publisher's uplink
or the native viewer's downlink, and bottleneck links with a tail-drop queue (`--uplink-kbps`,
`--downlink-kbps`); it reports freezes (gaps of 100 ms and more), the viewers' receive stats, and
per-layer encoder figures with `--layers`. `crates/flux-stream/examples/vt_bench.rs` measures
VideoToolbox alone in real time (mode, frames in flight, a falling target).

Measured on an M4 Pro against LiveKit 1.9.11 on the same machine, synthetic source, end-to-end
encrypted, before and after the loss, start-of-stream and encoder work (native viewer):

| | before | after |
| --- | --- | --- |
| 1440p60 H.264, 2% loss | 1920x1080, 47 fps, 186 frames lost, 3.2 s freezes | 2560x1440, 58 fps, 0 lost, longest gap 123 ms |
| 1440p60 HEVC, 5% loss | 1920x1080, 24 fps, 368 lost | 2560x1440, 59 fps, 0 lost |
| 1080p60 H.264, burst loss | 21 fps, 543 lost, 9.6 s frozen | 58 fps, 0 lost |
| Source 3456x2234@60 HEVC, clean | 2228x1440, p50 24 ms, 33 Mbps | 3456x2234, p50 14 ms, 6 Mbps |
| 1440p120 HEVC, clean | 1280x720, 27 lost | 2560x1440, 118 fps, p50 8 ms |
| 1440p120 H.264, clean | 960x540, 66 lost | 2560x1440, 115 fps, p50 11 ms |
| 1440p60 HEVC, 8 Mbps uplink | 41 fps, 271 lost, p95 738 ms, four rung changes | 2560x1440, 59 fps, 0 lost, steady p95 25 ms |
| Source 3456x2234@60 HEVC, 45 Mbps uplink | - | 3456x2234, 59 fps, 0 lost, p50 17 ms |

## Rooms and identities

The native publisher joins the screen room as `<userId>-stream` (the webview stays in it as
`<userId>` to watch). Viewers map `<userId>-stream` back to its member for names, and frame keys
for it are that member's `screen` keys (docs/E2EE.md).

## Watching

A stream counts as watched while it is shown at full size: the pinned tile, the floating player
or a pop-out, not a thumbnail. Each screen room member (the webview and each pop-out) tells the
room which members' streams it watches in the participant attribute `flux.watching`
(`"<userId>,<userId>"`, empty for none; `src/stores/voice/watching.ts`). What a window shows
settles for 400 ms before it counts, so a tile moving from the Streams tab to the floating player
is no change.

Cues, in a call and not while deafened: a stream starting and ending (ours included), us
opening and closing someone's stream, and, while we stream, a member starting or stopping to
watch ours (a member watching from the webview and a pop-out counts once). No cue for streams
or viewers already there when we join.

The pinned tile's stats show size, frame rate and codec; hovering them shows how the stream
arrives: receive delay, network jitter, packets lost, frames dropped before decoding, frames
decoded but not shown, and freezes since the tile opened. Read them when a stream stutters.

## In the desktop app

`src/stores/voice/native-stream.ts` drives the stream for a call; the Go Live picker
(`src/components/voice/GoLiveDialog.tsx`) chooses the target (with pictures from
`stream_thumbnails`: ScreenCaptureKit screenshots on macOS 14+, GDI captures encoded by WIC on
Windows), the preset
(resolution and frame rate, up to the display's refresh and what `stream_caps` measured), Motion
or Detail, and audio, and remembers them.

- Going live: `POST /api/voice/token` with `stream: true`, our own `screen` key installed for
  `<userId>-stream` and its send index set (`CallKeys.syncNativeStreamKey`, again on every
  `e2ee_execute`), then `stream_start` at the codec the viewers call for.
- The webview never subscribes to our own `<userId>-stream` (nor plays its audio); our tile shows a
  picture of the target, retaken every 2 seconds.
- Screen share video and its audio are received with `jitterBufferTarget = 0` where supported.
- Stopping: the stop button, leaving the call, switching rooms, a webview reload (and any stream
  left over from one) and quitting the app (`RunEvent::Exit`) all stop the stream.
- A stream with several layers gets a viewer quality menu (Auto, Source, 1080p, 720p, remembered
  per sharer). Every choice is a ceiling and the server picks the layer by bandwidth; Auto follows
  the size the stream is shown at.

## Windows

`crates/flux-stream/src/windows.rs` and `src/windows/`. One D3D11 device (video support,
multithread protected) is shared by capture, conversion and every encoder; it's the system's
default adapter (the one driving the primary display), or `FLUX_STREAM_ADAPTER=<index>` for
testing another GPU.

| Needs | For |
| --- | --- |
| Windows 10 1803 | Windows.Graphics.Capture (monitors and windows). Older: Desktop Duplication, monitors only |
| Windows 10 2004 | cursor on/off in WGC; process loopback audio. Older: the whole system mix, Flux included (noted in `CaptureStats::notes`) |
| Windows 11 | no yellow capture border (24H2: menus of a shared window, and the system thinning frames to the fps cap) |
| NVIDIA driver 522.25+ | NVENC driven directly (API 12.0, `nvEncodeAPI64.dll` from System32); AV1 needs an RTX 40 / Ada GPU or newer |
| GPU vendor's driver | Media Foundation hardware MFTs: NVIDIA, AMD (AMF; AV1 on RX 7000), Intel (Quick Sync; AV1 on Arc and Core Ultra) |

- Capture: frames land in WGC's pool and are drawn by the D3D11 video processor into pooled NV12
  textures (BT.709 limited range, signalled in the VUI) at `max_size`, letterboxed if the aspect
  differs. Desktop Duplication can only capture monitors on the shared device's GPU, draws the
  cursor in with GDI on a GPU texture, and turns rotated monitors upright. A window that resizes
  keeps the stream's size; its content is fitted in. Below the display's rate a frame that comes
  early waits for its slot (replaced if a newer one comes first), so the last change on screen
  always goes out. A still screen repeats the last frame at 5 Hz.
- Audio: a display share takes everything playing except Flux's process tree (WebView2's
  processes are in that tree); a window share only the shared app's tree.
- Encoding: `create_encoder` uses NVENC on NVIDIA (falling back to Media Foundation if a session
  won't open, e.g. the consumer driver's limit on concurrent sessions) and the MFT elsewhere. Both
  run CBR without B-frames, IDR on request plus a time-based safety keyframe, and drop (and count)
  the oldest waiting frame rather than queue more than two or three. A session that fails every
  frame for half a second makes `encode` return an error, so the caller can open another
  (for instance with `EncoderBackend::MediaFoundation`). `encoder_caps` opens real
  sessions from 4K down and times encodes (about a second, then cached).
- Windows-only extras: `start_capture_with` (`CaptureOptions`: BGRA output, repeat rate, forcing
  Desktop Duplication), `create_encoder_with` (`EncoderOptions`: backend, NVENC intra refresh),
  `Surface::from_texture` and `d3d11_device` for other sources, `adapter_name`.
- Contract additions (additive, with defaults): `Capturer::stats` / `CaptureStats`, and
  `Encoder::name`.

What's verified, and how: written on a Mac, then run with `win_capture_encode` on one NVIDIA
system (RTX 5090, driver 621.14, Windows 11 build 26200, a 5120x1440 240 Hz display), with
something moving on screen for 10 s per run. Mean encode time and frames dropped (capture plus
encoder):

| Source, backend | H.264 | HEVC | AV1 |
| --- | --- | --- | --- |
| window 2546x1432 at 240, WGC, NVENC | 240 fps, 3.2 ms, 0 | 240 fps, 3.9 ms, 0 | 240 fps, 3.3 ms, 1 |
| window 2546x1432 at 240, WGC, Media Foundation | 239 fps, 2.9 ms, 0 | 239 fps, 3.5 ms, 0 | 238 fps, 2.7 ms, 0 |
| display 3840x1080 at 240, WGC, NVENC | 241 fps, 3.3 ms, 0 | 235 fps, 8.6 ms, 10 | 241 fps, 3.3 ms, 0 |
| display 5120x1440 at 144, WGC, NVENC | won't open | 136 fps, 11.4 ms, 15 | 145 fps, 5.5 ms, 0 |
| display 5120x1440 at 144, WGC, Media Foundation | won't open | 143 fps, 7.0 ms, 0 | 143 fps, 4.7 ms, 0 |
| display 3840x1080 at 144, Desktop Duplication, NVENC | 145 fps, 3.7 ms, 0 | 144 fps, 5.0 ms, 0 | 144 fps, 3.6 ms, 0 |

H.264 stops at 4096 pixels wide on NVIDIA, so the app's stream steps down a size when no
encoder opens. At 5120x1440 and 240 fps HEVC and AV1 fall behind (171 and 194 fps); the app
caps capture at 144. The NVENC HEVC column is preset P3, which falls behind at about a gigapixel
a second (5120x1440 at 144, 3840x1080 at 240). HEVC for motion therefore uses P2 from 4
megapixels at 144 fps: at 5120x1440 and 144 P2 held 144 fps at 6.4 ms with nothing dropped, and
on game footage at that size it scored within 0.05 VMAF and 0.06 dB PSNR of P3 at 17 to 50 Mbps.
With a game in a match on the same GPU (84 to 96% busy) NVENC itself slows down: at 5120x1440
AV1 took 7.4 ms a frame in the encoder (about 135 fps, so the stream steps down a size) and HEVC
on P2 fell behind the same way, while at 3840x1080 AV1 (4.3 ms) and HEVC (5.3 ms) held 144 fps
with nothing dropped. Capture and conversion took under 0.1 ms a frame, and raising the D3D11
device's GPU thread priority to 7 changed nothing.
Every file decodes cleanly, its colours within 1/255 of the source, BT.709 limited range
signalled. A window share's audio held only that app (another app playing at the same time was
43 dB down, at the noise floor); a display share held both. Still unproven: AMD and Intel, and
Flux's own voice kept out of a share's audio in a real call. The platform-free parts (bitstream
clean-up, stats, scaling geometry, clock rebasing, NVENC presets) are unit-tested on any host
(`cargo test -p flux-stream --test windows_pure`); see the header of
`crates/flux-stream/examples/win_capture_encode.rs` to run the rest.

In a call, the Windows desktop app (dev build) streaming to a Mac viewer through LiveKit 1.9.11
on the LAN, end-to-end encrypted: the display at Source, 5120x1440 at 144, HEVC on P2, with a
full-screen animation running. It held 144 fps at full size for 60 s with 6.25 ms mean encode
(6.8 ms at most), nothing dropped or lost, a 1 to 2 ms round trip, and no size changes. The
viewer decoded in hardware in about 2.7 ms with a 9 ms jitter buffer. A still desktop holds full
size too. There the GPU idles in its lowest power state and the same encoder takes 17 to 19 ms
a frame at 6 to 9 fps, which the ladder now ignores (encode times only count while frames come
at half the target rate or more). When LiveKit restarted mid-stream, the app republished on its
own and was back at 144 within about 15 s.

HEVC from Windows needs two things in webrtc-sys that the Mac gets from VideoToolbox:

- The H265 format offered for the pre-encoded sender carries `profile-id=1;tier-flag=0;
  level-id=186;tx-mode=SRST` (Main, main tier, level 6.2, which covers 5120x1440 at 144). LiveKit
  (Pion) matches H265 on profile and tier, and answers a bare `H265` without it.
- H265 in the recvonly sections. Pion settles a PeerConnection's video codecs from its first video
  m-section, and on the stream connection that is a recvonly one built from the decoder factory.
  Windows has no H265 decoder, so H265 never entered the set and the publish was answered with
  VP8 (nothing sent: every encoded frame dropped inside WebRTC). The decoder factory therefore
  lists a receive-only H265 with the same fmtp wherever no real decoder does. Nothing decodes it:
  the desktop app never subscribes to video (viewing happens in its webview).
