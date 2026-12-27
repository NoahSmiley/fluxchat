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
- The desktop app's webview keeps viewing (hardware decode in WebKit / WebView2).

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

### Frame pacing

Below the display's rate the system is asked for every change on screen (ScreenCaptureKit's
minimum frame interval at one refresh; Windows.Graphics.Capture's at three quarters of one) and
the capture side picks frames on the stream's rate from them (`Pacer` in
`crates/flux-stream/src/pacer.rs`, shared by both backends). Asking the system for the stream's own
rate lost frames: both skip a change that comes even slightly before their interval is up and
never send it later, and content on its own clock (a game, a video) changes on the display's
refreshes with jitter.

- Measured on a Mac (a 60 fps pattern window on a 120 Hz panel, interval 1/60 s): 57.4 frames a
  second of 60 captured, the rest lost before the encoder. Asked for every refresh: 60.0.
- Simulated on Windows from the code (interval at whole refreshes less a quarter, 15.6 ms for 60
  fps on 240 Hz): a game at 144 fps came out at 48, at 100 fps 50, at 165 fps 55, at 60 fps with
  1.5 ms of frame-time jitter 56.6, and with G-SYNC worse (75 fps: 37.5, 200 fps: 50). Asked for
  every refresh, each gives 60.
- The pacer's budget holds a frame and a quarter (it held exactly one, which threw away the time a
  held and replaced frame had waited: 72 changes a second, a 144 Hz display's every other refresh,
  gave 57.6 fps, 82.5 gave 55). It decides on the time a frame was on screen (the system's
  presentation time, on whole refreshes) rather than when the capture thread got it: arrival
  jitter at an even 2:1 picked frames 8, 17 and 25 ms apart.

Frames then go to the encoder on an even clock (`even_timestamp` in `stream/pipeline.rs`): a frame
is stamped no less than a frame interval (less 1 ms) after the one before, and at most half an
interval after its own time. Content drawn a frame apart lands on a 120 Hz panel 8, 17 or 25 ms
apart, and a viewer renders frames at their timestamps, one per refresh of its own display, so two
frames stamped 8 ms apart fall in one 60 Hz refresh and one is never shown.

### A target that changes size

A window resized while it streams is followed: frames come at the budget's size for its new
shape (`flux_stream::fit_within`, a preset's pixels and lines, `SizeBudget`), and the encode
thread opens encoder sessions of that shape (both layers, a keyframe) before the first frame of it.
Both systems used to keep the size the stream started at and fit the new shape inside it, so a
window made 16:9 after it started square stayed a square with bars above and below. Measured on a
Mac (a 1080 x 1080 window made 1920 x 1080 mid-stream): before, the viewers decoded 1080 x 1080
with a black bar at the bottom for the rest of the stream; after, 1920 x 1080 within a second, no
bars. ScreenCaptureKit is reconfigured (`updateConfiguration`) from the frames' content rectangle;
Windows.Graphics.Capture's buffers already follow the window, and the NV12 pool is remade at the
new size. A new size is followed once it has held for 300 ms (`RESIZE_SETTLE`): a window being
dragged passes through many, and each followed would be new encoder sessions and keyframes.

## Encoding

| | macOS | Windows |
| --- | --- | --- |
| API | VideoToolbox (`VTCompressionSession`) | Media Foundation hardware MFTs (NVIDIA, AMD, Intel), with NVENC used directly where present |
| Codecs | HEVC, H.264 (no Apple chip encodes AV1 in hardware) | AV1, HEVC, H.264, as the GPU offers |
| Low latency | `RealTime`, no frame reordering, `MaxFrameDelayCount` 0; H.264 with `EnableLowLatencyRateControl`, HEVC in the normal mode with speed priority and a hard data rate limit (below) | `CODECAPI_AVLowLatencyMode`, no B-frames, CBR/low-delay VBR; NVENC ultra-low-latency tuning |

- No B-frames, one frame in, one access unit out, as soon as it's ready. Up to two frames are
  in the encoder at once: Apple's engines encode two at the same time, so a frame's own time in
  the encoder stays the same while twice as many get through.
- macOS, measured on an M4 Pro (with `vt_bench`, a VideoToolbox benchmark since removed): HEVC in
  the normal mode with speed priority takes 4.9 ms per 2560 x 1440 frame and 9.2 ms at 3456 x 2234,
  half the low-latency mode's 8.4 and 19.4 ms, and with a data rate limit of 1.5x the target over
  a quarter second it follows a falling target within a second (30 to 4 Mbps: 3.8, 4.2, 3.9
  Mbps the next seconds) while spending only what the content needs below it. H.264 is no
  faster in that mode and overshoots a low target two to four times, so it keeps the
  low-latency rate control (2x over a second), which holds the target by dropping frames.
- HEVC in that mode gets a quality ceiling (VideoToolbox's `MinAllowedFrameQP` at 20). Its rate
  control gives a keyframe at a high target whatever the data rate limit allows: 641 to 731 KB
  at 30 Mbps for 2560 x 1440 (a keyframe every half second), against 33 KB for the frames
  between, each one a burst every frame behind it waits for when a viewer joins. With the
  ceiling: 453 to 564 KB (3456 x 2234 at 35 Mbps: 575 to 626 against 671 to 730), and nothing
  changes below about 10 Mbps at 2560 x 1440, where frames never reach QP 20. A second, one-frame
  data rate window does not bound a frame (457 to 609 KB still came through), and a ceiling set
  for the keyframe alone stays in force for the frames after it. The ceiling also holds the frames
  between keyframes at that quality (33 to 19 KB at 30 Mbps): the harness's decoded picture
  measured 46.5 to 47.1 dB PSNR against 47.2 to 49.6 without, all well past where a difference
  shows.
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
- Software encoding is never used for screen share.

### The encoder probe

`encoder_caps` (`stream_caps`, which the Go Live picker asks for each time it opens) finds what
each hardware encoder really does by opening sessions and timing encodes, at the largest size
any attached display streams at: its Source size (`flux_stream::source_size`, up to 4K worth of
pixels), read from CoreGraphics or GDI, which need no permission (`crates/flux-stream/src/caps.rs`).

- macOS: first the size that covers every display, by pixels and longer side (a 3456 x 2234
  panel is measured there; beside a 5120 x 1440 display, at 5120 x 1508), then for an engine
  that refuses it the 16:9 sizes from 8K down that are smaller on a side. `create_encoder` takes
  sizes that fit what the probe saw encode, by pixel count and longer side, since VideoToolbox
  opens sessions it then can't encode with; a frame that doesn't fit makes it measure again up
  to that size.
- Windows: the 16:9 sizes (4K, 1440p, 1080p, 720p) from the smallest with the pixels of the
  largest display, down: a 5120 x 1440 display from 4K as before, a 1080p one from 1080p.
- The result is kept for the run and in `encoder-caps.txt` in the app's cache directory, for
  this machine as it is: its model and macOS build on a Mac; on Windows the GPU's PCI ids, its
  driver version and the system's Media Foundation. It is measured again when a display needs
  a larger size than the kept result covers, when any of those change, after 30 days, or when
  the file is gone; a probe that found no encoder is never kept in the file.
- On an M4 Pro (3582 x 2314, the panel's More Space mode) the first probe took 1.0 s, 132 ms of
  CPU and a 129 MB peak (from 8K down: 2.1 s, 178 ms and 343 MB); a later run reads the file in
  12 ms.

## Quality

| Preset | Resolution | Frame rate | Starting bitrate |
| --- | --- | --- | --- |
| Source | the display's own (up to 4K) | the display's refresh (up to 144) | per resolution and rate |
| 1440p | 2560 x 1440 | 60 / 120 | 20 / 30 Mbps |
| 1080p | 1920 x 1080 | 60 / 120 | 12 / 18 Mbps |
| 720p | 1280 x 720 | 60 | 6 Mbps |

The starting bitrate is a ceiling too, and the home's upload may hold a stream under it ("Upload").

A named preset is a number of pixels and of lines, not a box: at most the pixels of its 16:9 size
(what its bitrate is for) and at most its lines on the short side, at the target's own aspect
ratio, never scaled up (`capture_size` in `crates/flux-voice/src/stream.rs`, `streamSize` in
`src/stores/voice/go-live.ts`). A 16:9 display gets the sizes in the table; a 32:9 5120 x 1440
display gets 3620 x 1018 at 1440p, 2714 x 764 at 1080p and 1810 x 508 at 720p, where fitting the
16:9 box by width gave 2560 x 720 and 1280 x 360, half and a quarter of the pixels paid for.

Two modes: **Motion** (games, video: hold the frame rate, give up resolution first) and
**Detail** (text, code: hold resolution, give up frame rate first).

The starting rung is the largest the encoder sustains at the frame rate, from its throughput
with two frames in flight ("The encoder probe", above). On an M4 Pro, Source at
3456 x 2234 holds 60 fps in HEVC (9.2 ms per frame, 2x headroom) and in H.264 (the engine's
limit, about 62 fps), and 2560 x 1440 holds 120 fps in both.

## Codec choice

Every client reports what it can decode in hardware (AV1, HEVC, H.264). The streamer uses the
best codec that it can encode in hardware and every current viewer can decode: HEVC, then H.264.
If a viewer joins who can't decode the current codec, the stream switches (a new keyframe in the
new codec), never leaving a viewer with a black tile.

Not AV1, although encoders and viewers support it: no viewer can decrypt an end-to-end encrypted
AV1 stream. `STREAMABLE` in `codec-choice.ts` leaves it out. There are two problems, and only the
first has a fix:

- The server. LiveKit finds keyframes by reading the payload. H.264 and HEVC keep their NAL
  headers in the clear; an AV1 frame is encrypted whole, so the server never sees a keyframe,
  never starts forwarding, and keeps asking the streamer for one ("sending PLI for layer lock").
  Measured Windows (NVENC AV1) to a Mac viewer: no frames forwarded, about 1.5 keyframe requests a
  second. Given the dependency descriptor header extension (sent in the clear), LiveKit 1.9.11
  forwards AV1 by that instead (`videolayerselector.DependencyDescriptor`): libwebrtc offers it
  with the field trial `WebRTC-DependencyDescriptorAdvertised`, LiveKit answers it for video, and
  the pass-through already writes one per frame (an L1T1 structure on keyframes). In the harness
  (encrypted AV1, 640x360 at 30) the server then forwarded every frame to both viewers (1,061
  packets, 103 frames each in 8 s) where without it the viewers' tracks never started.
- The viewers. livekit-client's E2EE worker (2.17, the webview's and the browser's) refuses AV1:
  every frame fails with "av1 is not yet supported for end to end encryption". And WebRTC
  packetizes AV1 by its OBUs, which on an encrypted frame are noise: the frame that reaches the
  viewer is not the one that was encrypted (the worker read key indexes 30, 76, 213 from the
  trailer, where 0 was sent), so the native frame cryptor fails too (`DecryptionFailed`, nothing
  decoded, a keyframe request a second). The same stream unencrypted decodes in full at both
  viewers (214 of 214 frames). Fixing this needs AV1-aware frame encryption in libwebrtc's and
  livekit-client's cryptors (OBU headers left in the clear), not something Flux can do.

The measurements above used a software AV1 encoder (rav1e) in the stream harness; neither is kept.
To check again, commit fb377e8 has the encoder and `git log --grep 'native measurement examples'`
finds the harness.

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

Target: under 100 ms glass to glass on a home network, and a picture that moves smoothly for a
viewer across the internet. Budget: capture under one frame, encode under 8 ms per frame at
1440p60, network, a receive jitter buffer as large as the viewer's network needs and no larger,
hardware decode, display.

The server sends no playout-delay extension (`livekit-server/livekit.yaml`, `room.playout_delay`):
each viewer's jitter buffer sizes itself to its own path, a few ms on the LAN, more for a remote
viewer on Wi-Fi. It used to send 0/0, which Chromium (and so WebView2) takes as "render on
arrival" for good (`VCMTiming::UseLowLatencyRendering`: min 0 and max at most 500 ms):

- no jitter buffer: the frame's render time is "now", and the extension's max overrides every
  minimum, a receiver's `jitterBufferTarget` and audio/video sync included;
- frames that arrive bunched (after a retransmission, a delay spike) are dropped before decoding
  but the newest (`FrameDecodeTiming`'s fast-forward, counted in `framesDropped`);
- the page's smoothness renderer is switched off for that video, so after decoding the newest
  frame per display refresh wins.

On one machine nothing arrives late, and that is where 0/0 was measured (0 frames missing at 2%,
5% and burst loss). Across the internet every late packet freezes the picture. Measured with
LiveKit 1.13.11 (the production version) and Chrome, a 1280x360 H.264 stream at 60 fps and 6 Mbps
(production's second stream) to a viewer through a relay adding 20 ms of delay with jitter, 30 s
per run, two runs each (freezes as WebRTC counts them: a gap over three frames and 150 ms):

| Viewer's path | 0/0: freezes, time frozen, frames dropped before decode | no extension |
| --- | --- | --- |
| 20 ms, jitter (half-normal, 6 ms) | 0, 0 s, 0 | 0, 0 s, 0 |
| the same, 0.5% loss, a 40 ms spike in 400 packets | 46, 8.5 s, 36 | 4.5, 0.9 s, 22 |

The cost is latency. Without the extension the viewer's video waited 45 ms on a clean path and 70
to 90 ms on the impaired ones (under 1 ms and 7 to 53 ms at 0/0): its jitter buffer, and audio
and video sync (`sync_streams`) holding the video to the stream audio's own buffer. The time
between frames reaching the renderer varied less (4.0 against 4.7 ms standard deviation on the
jittery path; 4.0 against 6.3 ms with the publisher's sends 0 to 12 ms late, as Windows timer
waits made them: "Windows", Capture). WebKit (the macOS viewer) holds 16 to 32 ms on the LAN
where it held none.

## Upload

The server runs at home, and the stream leaves it once for every member who watches it: after
0.8.2 a member receives a stream only once they choose Watch ("Watching", below), one copy each
(their window or, popped out, their pop-out; never both). Before that every member's webview
subscribed to every stream (it showed them as thumbnails), and so did each pop-out, so a stream
nobody looked at still cost a copy per member. Native stream publishers subscribe to nothing.
Remote members' copies all go out through the home's upload, which the publisher's own estimate
never sees: its path to the server is the LAN. One stream at 1440p60 (20 Mbps) to two remote
members is 40 Mbps, more than a 37 to 40 Mbps upload has.

So the server has a budget for streams, `STREAM_UPLOAD_KBPS` (24,000 by default, 0 for none; each
other voice server has its own, `docs/ARCHITECTURE.md`, "Voice servers"; it
comes with the stream token as `streamUploadKbps`), and the streamer's app holds each copy to it
over the copies: `uploadCapKbps` in `src/stores/voice/native-stream.ts`, sent with `stream_start`
and again through `stream_set_upload_cap` as members come, go and start or stop watching (after
800 ms, with the codec check), never under 2 Mbps. The copies are counted by `streamCopies`
(`src/stores/voice/watching.ts`): one for each member whose `flux.watching` names us, among the
clients that say they receive only what they watch (`flux.subscribes: watched`), and one for every
client that doesn't say so (an older desktop, the iPhone today), which takes every stream. With
nobody watching the next viewer gets the whole budget. The encoder takes it as the network's estimate within a frame, and the
ladder gives way as for a low estimate (`Ladder::set_upload_cap`). With 24 Mbps:

| Copies (members watching) | Each | 1440p60 on a 32:9 display (3620 x 1018) |
| --- | --- | --- |
| 1 | 24 Mbps, so the preset's 20 | 20 Mbps |
| 2 | 12 Mbps | 12 Mbps |
| 3 | 8 Mbps | 8 Mbps, still above its floor (7.7) |
| 4 | 6 Mbps | a rung down, 2560 x 720 |

Three remote copies then take 24 Mbps plus about 5% for packet headers and retransmissions, room
music's lossless listeners about 1.1 Mbps each and voice 0.5 Mbps per remote listener: about 30
Mbps of a 37 Mbps upload, leaving room for keyframes and the rest of the house. Members on the
LAN count too (the app can't tell them apart), which only costs them quality.

Measured with LiveKit 1.13.11 and three Chrome viewers of a 2560x720 H.264 stream at 60 fps behind
one shared 37 Mbps link (20 ms away, a 200 ms queue), two runs of 30 s each: at 20 Mbps a copy,
with or without the playout delay, each viewer lost about 21,000 packets, asked for about 50
keyframes and decoded 7 to 15 frames a second; held to 8 Mbps a copy, nothing was lost, nothing
froze and each decoded 54 frames a second.

## Layers

A stream is published with two simulcast layers: the hardware encoder's stream, and below it a
second encoder's smaller one from the same frames (`low_layer` in `stream/ladder.rs`: the largest
rung of at most 720 lines, 360 below a 720p stream, whose floor fits 1.75 times over in 4.5 Mbps and
a third of the stream's bitrate, at twice its floor; none for a stream of 540 lines or fewer).
1080p60 at 12 Mbps gets 1280 x 720 at 60 fps and 3.9 Mbps (H.264; 2.7 in HEVC), a 32:9 1440p
stream 1920 x 540. The server sends each viewer the layer its connection holds, switching on a
keyframe of the layer it moves to; a viewer who holds the full stream gets it as before.

With one layer the server could only keep sending it to a viewer whose connection can't carry it,
however congested. Measured (1080p60 H.264 at 12 Mbps, two viewers, one of them held to a rate by a
relay with a 200 ms queue in front of its downlink, as the streamer's shared home upload or a
viewer's own connection holds it; LiveKit 1.9.11, Chromium viewers):

| Viewer held to | before: frames shown a second, frozen, lost | after |
| --- | --- | --- |
| nothing | 55.0 (57.2 decoded) | 59.1 (60 decoded), 1920 x 1080 |
| 12 Mbit/s | 2.6, frozen 21 s of 30, 27% of packets lost, 30 keyframe requests | 58.5, 1280 x 720, none frozen, nothing lost |
| 6 Mbit/s | 0, 54% lost | 58.3, 1280 x 720, none frozen, nothing lost |

The held viewer's keyframe requests went to every viewer: the other one decoded 21 keyframes in
those 30 s (each a burst on the link, and at a low bitrate a blurred picture) against one after.
A viewer moved to the lower layer in the middle of a stream freezes for the few seconds the
server takes to see the congestion (two freezes, 3.2 s in all, when 6 Mbit/s came on).

How (`webrtc-sys`, Flux's additions in `flux.h` and the pass-through encoder): the lower layer's
access unit is handed in with the top one's for the same picture (`flux_set_lower_layer`, then the
frame itself on the same thread; the encode thread pairs the two encoders' output by timestamp and
sends whichever finishes second with both). The pass-through says it does simulcast, finds the top
and lower streams by size (LiveKit's SDK lists the full size first), sends each from its own
access units with its own reference chain, and reports per layer the keyframes asked for and
WebRTC's bitrate for it (`flux_take_layer_keyframe`, `flux_layer_rate_bps`). The top layer's
encoder follows its own share of the bitrate; the lower one is held to its own, and is not encoded
while WebRTC leaves it out. Not for AV1 (its pass-through keeps one stream's dependency structure).

What it costs: the lower layer's encoder (a quarter of 1080p's pixels) and its bits on the
streamer's own upload to the server, 3.9 Mbps beside 12 at 1080p60 (+32%), on the LAN for a
streamer at home and on their upload for a remote one. What leaves the server is one layer per
viewer, as before, so the home's upload is never more than with one layer, and less for every
viewer on the lower one.

## Readouts

What the app shows about a stream is measured, never a setting, and a target is shown only as one,
beside the measurement ("57 fps, target 60"). Each number is the last second's.

- Watching (the Streams tab, theatre mode, the floating player, the pop-out): the size decoded
  (the layer received, whatever was chosen), frames shown a second (each new picture the video
  element puts on screen, counted by `requestVideoFrameCallback`; it was the frames handed to the
  element, shown or not), the codec and the bitrate received. Hovering it: frames decoded, the
  streamer's target size and frame rate (`flux.stream`, said by the streamer's window), the jitter
  buffer and decode, network jitter, the last second's packet loss, frames dropped and not shown,
  freezes (`useVideoStats.ts`, `useStreamReadout.ts`).
- Each viewer tells the room what it gets every 4 s (`flux.received`: frames shown, the size,
  loss, freezes; `stores/voice/stream-report.ts`), and the streamer's stream details list it by
  viewer: the stream as it is where it is watched.
- Streaming (the stream bar and its details): frames captured, encoded and sent (WebRTC's count),
  each against the preset's rate; the size captured and encoded; time in the encoder; the bitrate
  sent (headers and retransmissions in) against the network's; what holds the stream under its
  preset (`heldBy`: the streamer's upload, the server's budget over its copies, the encoder's
  speed, its dropped frames, or no encoder at the bigger sizes); the lower layer; frames lost by
  stage.
- "Copy logs" and "Copy diagnostics" carry the same numbers, once a second for the last two
  minutes, summarised (mean, least and most of each, the sizes seen) with the last 10 seconds
  listed (`stores/voice/stream-diagnostics.ts`): from the streamer's app while it streams and the
  viewer's window while it watches there.

Before, the streamer's summary was the encoder's output rate, upstream of everything a viewer
loses: it read 60 while a viewer behind a congested link was shown 2.6 frames a second. The
viewer's readout counted frames handed to the video element, shown or not, and its packet loss
was since the stream opened.

## Loss

- Retransmission on its own stream (RTX), negotiated both ways: the server lists `video/rtx`
  (without it LiveKit negotiates none) and the publisher keeps `rtx` in its codec preferences
  (LiveKit's SDK offers only the chosen codec; webrtc-sys adds RTX back). Without RTX the
  pacer's padding goes out on the media stream; a lost padding packet is a gap nothing can
  repair, and every viewer holds all later frames until it asks for a keyframe after 3 s.
- LiveKit asks the publisher to resend a lost packet 20 ms after the gap at the earliest; frames
  waiting for it are late by about that (p95 about 50 ms at 2% loss at 1440p60). Nothing in
  LiveKit's configuration changes that: the server's NACK queue (`nack.NackQueueParamsDefault`
  in LiveKit's mediatransportutil: 20 ms before the first request and between tries, then 1.25x
  the round trip per try, 5 tries) is compiled in, and `livekit.yaml` sets only the size of the
  packet buffers retransmissions come from. Forward error correction is no way around it either:
  LiveKit 1.9.11 registers a fixed list of video codecs (VP8, VP9, H.264, AV1, H.265, each with
  RTX) and RED only for Opus, so video RED, ULPFEC and FlexFEC are never negotiated, whatever
  `enabled_codecs` lists, and the server could not forward them.
- Random loss alone does not lower the rate. libwebrtc's loss-based estimator (v2) puts loss above
  5% down to the rate: past it, its instant upper bound is 100 kbps over (loss - 0.05), and the
  loss it accepts as the link's own shrinks towards 5% as the rate grows, so 5% random loss
  crossed it whenever a window came out a little higher and the estimate fell (harness, 5%
  random uplink loss: from 34.8 to between 5.2 and 13.9 Mbps at 3456 x 2234@60, from 33.6 to
  between 12.4 and 20.8 at 1440p120, in nine runs of ten). With both offsets at 10%
  (`WebRTC-Bwe-LossBasedBweV2`) ten runs of the same held the
  full rate throughout, and a real bottleneck still sets it (the delay signal, and loss over
  10%): an 8 Mbps uplink holds 8.1 to 8.9 Mbps either way, and a 4 Mbps one 1.7 to 3.5. Like the
  other trials here it is set for the whole process (`StreamClient::new`), so the voice
  connection's estimator gets it too.

## Start of stream

- libwebrtc caps every bandwidth probe at 5 Mbps unless the transport has a max bitrate, and a
  probe's result replaces the estimate: a stream that started at 18 Mbps fell to 5.3 Mbps within
  a second and climbed back at 0.5 Mbps/s. The stream sets the max (`x-google-max-bitrate`, 1.3x
  its video bitrate plus 0.5 Mbps) on every answer while it runs.
- It starts at a third of its bitrate: the first probes (3x and 6x the start) find what the link
  carries within about 100 ms, and the first keyframes on a slow link are a third the size.
- The first keyframe is encoded once WebRTC can send it. A pre-encoded sender starts on a real
  encoder (which drops what it is given) and moves onto the pass-through once WebRTC has a rate
  for it, with the frame after that; so every start encoded a keyframe that went nowhere, and
  the frame after it found the chain broken and asked for another at once (two frames dropped
  inside WebRTC). Now each capture hands in an empty access unit until the pass-through has
  taken one with a rate (it sends nothing for it, and hands its rate back), 27 to 49 ms after the
  first capture, and the next capture is the first keyframe, encoded at the network's first
  target: one keyframe fewer per start, nothing dropped, the first one 105 KB instead of an
  unsent 207 KB and a sent 130 KB (1440p60 HEVC; H.264 100 instead of 182 and 129). The first
  second is no faster for it on a slow link: what a viewer waits for there is the keyframe its
  own subscription asks for 100 to 250 ms in (190 to 260 KB, a quarter second at 8 Mbps), which
  comes either way.
- An ICE route change resets the estimator to the lower of the start and its current estimate
  (`WebRTC-Bwe-SafeResetOnRouteChange`), not back above a slow link.
- The congestion window lowers the encoder's target instead of dropping frames before it
  (`WebRTC-CongestionWindow` `DropFrame:false`): a dropped pre-encoded frame breaks the
  reference chain and costs a keyframe, which a congested link can least afford.

## Measured, not assumed

The pipeline was tuned with a stream harness, removed once the work was done
(`git log --grep 'native measurement examples'` finds it): a synthetic source stamped a frame
counter and capture time into every frame, native and Chromium viewers decoded them and reported
glass-to-glass latency, frames lost (and where: capture, encode, network, decode), freezes and
quality against the source, and a network simulator in webrtc-sys (removed with it) added random
or bursty loss and bottleneck links. `vt_bench` measured VideoToolbox alone.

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

And before and after the loss estimator, keyframe and stream start work (same setup; each row
two to five runs):

| | before | after |
| --- | --- | --- |
| 5% random uplink loss, Source 3456x2234@60 HEVC, estimate | fell to 13.9 and 8.7 Mbps, for 6 and 17 s | 34.8 Mbps throughout |
| 5% random uplink loss, 1440p120 HEVC / H.264, estimate | fell to 15.6 / 12.4 Mbps | 33.6 Mbps throughout |
| 8 Mbps uplink, 1440p60 HEVC, estimate | 8.1 to 8.6 Mbps | 8.2 to 8.8 Mbps |
| HEVC keyframe at 30 Mbps, 2560x1440 (vt_bench) | 641 to 731 KB | 453 to 564 KB |
| Stream start, 1440p60 HEVC | three keyframes (207 KB encoded and dropped), two frames dropped in WebRTC | two keyframes (first 105 KB), none dropped |
| Encrypted AV1 (software, 640x360@30) | nothing forwarded | forwarded with the dependency descriptor; neither viewer can decrypt it |

### Frames as viewers see them

The harness behind the "Layers" and "Frame pacing" numbers (kept out of the repository): a window
drawing a game-like grey pattern (a texture panning 14 px a frame, a box crossing it, a square of
fresh noise each frame, a frame counter in blocks along the top), streamed through the real native
publisher (ScreenCaptureKit, VideoToolbox, the pass-through, frame encryption) into a local
LiveKit, and watched in the real app by two muted Chromium viewers, each behind a UDP relay that
can hold what the server sends it to a rate. Each viewer reads the counter off every frame its
video presents (`requestVideoFrameCallback`), so frames shown, missing and repeated, the gaps
between them and the judder of the motion are counted exactly, and scores presented frames
against the pattern (PSNR and SSIM; the pattern is integer arithmetic both sides repeat).

Where frames went, 1080p60 H.264 at 12 Mbps on an M4 Pro, unconstrained: drawn 60.5 a second;
captured 57.2 before the pacing work, 60.0 after; encoded, sent, received and decoded the same as
captured; shown 55.0 to 55.3 before (198 gaps of two refreshes or more in 30 s, judder 6.7 ms), 58.3
to 59.1 after (65 to 103, 4.0 to 5.2 ms). What is still lost after decoding is the source's own
cadence on the Mac's 120 Hz compositor, which a 60 Hz viewer can't show (runs with an even source
showed 60.0 of 60). Picture quality at 12 Mbps on this content: PSNR 28.2 dB, SSIM 0.60 at 1080p
(the square of noise holds the encoder at QP 36; without it 43.7 dB, SSIM 0.988); the lower layer
24.2 dB, SSIM 0.56, scaled up for scoring.

## Rooms and identities

The native publisher joins the screen room as `<userId>-stream` (the webview stays in it as
`<userId>` to watch). Viewers map `<userId>-stream` back to its member for names, and frame keys
for it are that member's `screen` keys (docs/E2EE.md).

## Watching

Watching is chosen (docs/DESIGN.md, "Watching", the definition both apps follow): it starts with
Watch and ends only with Stop watching, closing the floating player or the pop-out with its close
button, watching another stream, leaving the call or the stream ending. Where the stream shows has
no say. The voice store holds the choice (`watchedScreenShare`), one stream at a time.

What a call member receives when someone streams and they haven't chosen to watch: nothing of the
stream. The webview joins the screen room with `autoSubscribe: false`, so the server only says who
publishes what (the track list, a few hundred bytes); the member lists the stream from that and
from the sharer's attribute `flux.sharing` ("Zed", "Built-in Display": what their app shares; a
window's application, never its title), and plays the stream-start sound. No video, no audio, no
thumbnails (the old thumbnails were the live stream at full rate, scaled down, so they are gone
rather than kept). `src/stores/voice/subscriptions.ts` subscribes to the watched stream's video
and its audio and to nothing else, and unsubscribes on Stop (or on watching another, which moves the
subscription); a track the server sends anyway (a race with Stop) is let go at once and never
played. Popped out, the pop-out takes the video on its own connection (also `autoSubscribe:
false`, subscribing only to that stream's video) and the main window keeps only the audio, which it
plays as before. Our own stream is never received: watching it shows `stream_thumbnails` pictures
of the target, every 2 seconds.

Each screen room member (the webview and each pop-out) tells the room:

- `flux.watching`: the member whose stream it watches (`"<userId>"`, empty for none;
  `src/stores/voice/watching.ts`). The webview sets it from the store's choice, at once, and again
  after a reconnect (a rejoin keeps no attributes); never for our own stream. The pop-out leaves it
  to its window: one member, one copy.
- `flux.subscribes: "watched"`: that it receives only the stream it watches (set with `flux.decode`
  by `reportDecoders`). The streamer counts copies by it ("Upload").
- `flux.sharing`: set by a streamer's webview while it streams (`sharingLabel` in `go-live.ts`),
  removed when it stops.

From everyone's `flux.watching` each client knows who watches each stream (`streamViewers`, the
Streams tab's "2 watching"). Cues, in a call and not while deafened: a stream starting and ending
(ours included); us starting and stopping to watch (switching plays one start, and a stream that
ends plays its end cue rather than our stop); and, while we stream, a member starting or stopping to
watch ours, once each by member (a member's webview and pop-out count once). A viewer who stops
while still in the room is heard at once; one who leaves the room (a dropped connection, a
reconnect, theirs or ours) is heard only if they aren't back watching within 3 s
(`RECONNECT_GRACE_MS`). No cue for streams or viewers already there when we join.

The watched stream's readout ("Readouts", below) shows what is really shown there; hovering it
shows how the stream arrives. Read it when a stream stutters.

What still costs while nobody watches: the streamer's one copy up to the server (native publishers
run with dynacast off, so they send whether or not anyone subscribes). For a member streaming at
home that is the LAN; for a remote streamer it is their upload and the home's download. Pausing the
encoder while `streamCopies` is 0 would save it, and is not done.

The iPhone watches too (`ios/Flux/Call/ScreenRoom.swift`), as `<userId>` in the screen room. It
reports `flux.decode` as `h264` (every iPhone decodes HEVC in hardware, but the native frame
cryptor's HEVC path hasn't been run against the desktop's streams, so a phone in a call holds its
streams to H.264), and `flux.watching` as the desktop does, so streamers hear it start and stop
watching. It subscribes to a new stream only until a frame of it decrypts, and otherwise only to
the one it shows, full screen; without `flux.subscribes` the streamer counts it as a copy
("Upload"). To match the desktop it would list streams without subscribing (the server's track list
and group membership are enough), receive only the one chosen, say `flux.subscribes: watched`, and
follow the definition above. It plays the same cues, but none for viewers: it never streams.

## In the desktop app

`src/stores/voice/native-stream.ts` drives the stream for a call; the Go Live picker
(`src/components/voice/GoLiveDialog.tsx`) chooses the target (with pictures from
`stream_thumbnails`: ScreenCaptureKit screenshots on macOS 14+, GDI captures encoded by WIC on
Windows), the preset
(resolution and frame rate, up to the display's refresh and what `stream_caps` measured), Motion
or Detail, and audio, and remembers them.

- Going live: `POST /api/voice/token` with `stream: true`, our own `screen` key installed for
  `<userId>-stream` and its send index set (`CallKeys.syncNativeStreamKey`, again on every
  `e2ee_execute`), then `stream_start` at the codec the viewers call for, and `flux.sharing` said.
- The webview never subscribes to our own `<userId>-stream` (nor plays its audio), nor to anyone's
  stream before Watch; watching our own shows a picture of the target, retaken every 2 seconds.
- Screen share video and its audio are received with `jitterBufferTarget = 0` where supported.
- The watched stream has its own volume (0 to 200%) and mute, by the stream's controls on the
  Streams tab, in theatre mode, on the floating player and in the pop-out (`StreamVolume.tsx`).
  It is kept per streamer across launches (`flux-stream-volumes`, `loadStreamVolumes`), apart
  from that person's voice volume, and plays under the call's own volume: the stream's audio
  plays in the window's screen room through its own gain (`RemoteAudio`, keyed `stream:<userId>`),
  at the call's volume times the stream's. The pop-out's control changes the window's (it sends
  `stream-volume`, as its audio plays there).
- Stopping: the stop button, leaving the call, switching rooms, a webview reload (and any stream
  left over from one) and quitting the app (`RunEvent::Exit`) all stop the stream.

## Windows

`crates/flux-stream/src/windows.rs` and `src/windows/`. One D3D11 device (video support,
multithread protected) is shared by capture, conversion and every encoder; it's the system's
default adapter (the one driving the primary display).

| Needs | For |
| --- | --- |
| Windows 10 1803 | Windows.Graphics.Capture (monitors and windows). Older: Desktop Duplication, monitors only |
| Windows 10 2004 | cursor on/off in WGC; process loopback audio (older: no stream audio) |
| Windows 11 | no yellow capture border (24H2: menus of a shared window, and the system thinning frames to the fps cap) |
| NVIDIA driver 522.25+ | NVENC driven directly (API 12.0, `nvEncodeAPI64.dll` from System32); AV1 needs an RTX 40 / Ada GPU or newer |
| GPU vendor's driver | Media Foundation hardware MFTs: NVIDIA, AMD (AMF; AV1 on RX 7000), Intel (Quick Sync; AV1 on Arc and Core Ultra) |

- Capture: frames land in WGC's pool and are drawn by the D3D11 video processor into pooled NV12
  textures (BT.709 limited range, signalled in the VUI) at the preset's budget for the target's
  shape (`fit_within`). Desktop Duplication can only capture monitors on the shared device's GPU,
  draws the cursor in with GDI on a GPU texture, and turns rotated monitors upright. A window that
  resizes is followed ("A target that changes size"). WGC is asked for every refresh and below the
  display's rate a frame goes out as it comes unless it is too early for the frame rate (a budget
  of a frame and a quarter, spent a frame interval per frame, and a frame may go with half an
  interval in hand, judged by its presentation time: `Pacer`, "Frame pacing"); one too early is
  held a little over a frame and replaced if a newer one comes first, so the last change on
  screen always goes out. Frames the system already delivers at the frame rate never wait on a
  timer: Windows ends a timed wait on the process's timer tick (15.6 ms, as Flux never raises its
  timer resolution), and the earlier fixed schedule with 1 ms of slack made every frame wait for
  its slot, sending them up to a tick late at uneven times. A still screen repeats the last frame
  at 5 Hz.
- Audio: a display share takes everything playing except Flux's process tree (WebView2's
  processes are in that tree); a window share only the shared app's tree.
- Encoding: `create_encoder` uses NVENC on NVIDIA (falling back to Media Foundation if a session
  won't open, e.g. the consumer driver's limit on concurrent sessions) and the MFT elsewhere. Both
  run CBR without B-frames, IDR on request plus a time-based safety keyframe, and drop (and count)
  the oldest waiting frame rather than queue more than two or three. A session that fails every
  frame for half a second makes `encode` return an error, so the caller can open another.
  `encoder_caps` opens real sessions from the smallest 16:9 size that holds the displays, down,
  and times encodes (about a second, then kept: "The encoder probe").
- Contract addition (additive, with a default): `Encoder::name`.

What's verified, and how: written on a Mac, then run with a capture-and-encode harness (since
removed with the stream harness) on one NVIDIA system (RTX 5090, driver 621.14, Windows 11 build
26200, a 5120x1440 240 Hz display), with something moving on screen for 10 s per run. Mean encode
time and frames dropped (capture plus encoder):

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
(`cargo test -p flux-stream --test windows_pure`).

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
