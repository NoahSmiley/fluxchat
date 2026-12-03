# Streaming (screen share)

Goal: the best stream quality a connection can carry, with as little latency as possible, and
no frame ever lost to capture or encoding. When the network can't carry the stream, give up
sharpness (bitrate, then resolution) before frames. Same on macOS and Windows.

This follows the shape of Discord's Go Live engine, learned from what its macOS media engine
does (no code taken from it): native capture straight off the GPU, the platform's hardware
encoders driven directly with low-latency rate control, the best codec every viewer can decode,
and WebRTC only for transport, bandwidth estimation and encryption.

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
