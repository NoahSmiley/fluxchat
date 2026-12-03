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
| Low latency | `EnableLowLatencyRateControl`, `RealTime`, no frame reordering, `MaxFrameDelayCount` 0, prioritise speed | `CODECAPI_AVLowLatencyMode`, no B-frames, CBR/low-delay VBR; NVENC ultra-low-latency tuning |

- No B-frames, one frame in, one access unit out, as soon as it's ready.
- Keyframes only when asked (a viewer joins or loses packets) plus a long safety interval; a
  keyframe carries its parameter sets (SPS/PPS/VPS, or the AV1 sequence header).
- Bitstream out: H.264 and HEVC as Annex B access units; AV1 as a temporal unit of OBUs.
- Bitrate and frame rate follow the network's estimate as it changes, without resetting the
  encoder. Below the floor for the current resolution the encoder steps down a resolution rung
  (a keyframe); it steps back up when the estimate recovers and holds.
- Software encoding is never used for screen share in the desktop app.

## Quality

| Preset | Resolution | Frame rate | Starting bitrate |
| --- | --- | --- | --- |
| Source | the display's own (up to 4K) | the display's refresh (up to 144) | per resolution and rate |
| 1440p | 2560 x 1440 | 60 / 120 | 20 / 30 Mbps |
| 1080p | 1920 x 1080 | 60 / 120 | 12 / 18 Mbps |
| 720p | 1280 x 720 | 60 | 6 Mbps |

Two modes: **Motion** (games, video: hold the frame rate, give up resolution first) and
**Detail** (text, code: hold resolution, give up frame rate first). The stream starts at its
target bitrate rather than ramping up from a low guess.

## Codec choice

Every client reports what it can decode in hardware (AV1, HEVC, H.264). The streamer uses the
best codec that it can encode in hardware and every current viewer can decode: AV1, then HEVC,
then H.264. If a viewer joins who can't decode the current codec, the stream switches (a new
keyframe in the new codec), never leaving a viewer with a black tile.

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
under 8 ms per frame at 1440p60, network, a receive jitter buffer kept near zero
(`jitterBufferTarget` / playout delay 0 for screen share), hardware decode, display.

## Measured, not assumed

`crates/flux-stream` ships a synthetic source that stamps a frame counter and capture time into
every frame, and the interop harness decodes them on the receiving side. It reports glass-to-glass
latency, frames lost (and where: capture, encode, network, decode), and quality against the
source. Changes to the pipeline are judged by these numbers.

## Rooms and identities

The native publisher joins the screen room as `<userId>-stream` (the webview stays in it as
`<userId>` to watch). Viewers map `<userId>-stream` back to its member for names, and frame keys
for it are that member's `screen` keys (docs/E2EE.md).

## In the desktop app

`src/stores/voice/native-stream.ts` drives the stream for a call; the Go Live picker
(`src/components/voice/GoLiveDialog.tsx`) chooses the target (with pictures from
`stream_thumbnails`: ScreenCaptureKit screenshots on macOS 14+, none on Windows yet), the preset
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
caps capture at 144. NVENC HEVC on P3 falls behind at about a gigapixel a second (5120x1440 at
144, 3840x1080 at 240): at 5120x1440 and 144 P2 took 6.4 ms with nothing dropped, P1 4.0 ms. Every file decodes cleanly, its colours within 1/255 of the source, BT.709
limited range signalled. A window share's audio held only that app (another app playing at the
same time was 43 dB down, at the noise floor); a display share held both. Still unproven: AMD and
Intel, and Flux's own voice kept out of a share's audio in a real call. The platform-free parts
(bitstream clean-up, stats, scaling geometry, clock rebasing) are unit-tested on any host
(`cargo test -p flux-stream --test windows_pure`); see the header of
`crates/flux-stream/examples/win_capture_encode.rs` to run the rest.
