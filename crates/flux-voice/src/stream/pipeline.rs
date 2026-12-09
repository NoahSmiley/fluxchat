//! The stream's media path: capture -> encode -> LiveKit's encoded source, on dedicated
//! threads.
//!
//! ```text
//! capture thread (ScreenCaptureKit's queue)
//!     -> frame slot (newest wins; a frame replaced unseen is counted, never silent)
//! encode thread (real-time priority): rate and keyframe requests from WebRTC, the ladder,
//!     one frame in the hardware encoder at a time
//! encoder callback thread (VideoToolbox's): access unit -> NativeVideoSource::capture_encoded_frame
//! audio (ScreenCaptureKit's audio queue): 10 ms stereo chunks -> NativeAudioSource
//! ```
//!
//! Nothing is sent until the publications are known to be end-to-end encrypted (`secure`).

use std::borrow::Cow;
use std::collections::VecDeque;
use std::future::Future;
use std::pin::pin;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Waker};
use std::time::{Duration, Instant};

use flux_stream::{
    AudioChunk, Capturer, Codec, ContentMode, EncodedFrame, Encoder, EncoderConfig, Frame,
};
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::VideoResolution;

use super::ladder::{Change, Ladder};

/// Safety keyframe interval; keyframes otherwise come when a viewer asks.
pub const KEYFRAME_INTERVAL: Duration = Duration::from_secs(20);

/// Frames in the hardware encoder at once. Apple's engines encode two frames at the same
/// time: with two in flight a frame that takes 19 ms (HEVC at 3456 x 2234 in low-latency
/// mode) still leaves one every 9.5 ms, so the display's own size holds 60 fps; a frame's own
/// time in the encoder is the same as with one.
const MAX_IN_FLIGHT: u64 = 2;

/// Keyframes viewers ask for come at most this often: requests arriving sooner after a
/// keyframe wait for it (viewers joining together, a lossy link asking again) instead of
/// sending keyframes back to back, each of which holds every frame behind it in the pacer.
const KEY_SPACING: Duration = Duration::from_millis(250);

/// How long the stream waits for the pass-through (see [`StartGate`]) before its first keyframe
/// goes in regardless; if that one is dropped, the pass-through asks for another.
const START_WAIT: Duration = Duration::from_secs(2);

/// The stream's first keyframe goes in once WebRTC can send it (docs/STREAMING.md, "Start of
/// stream"). A pre-encoded sender starts on a real encoder, which drops what it is given, and
/// moves onto the pass-through once WebRTC has a rate for the stream, with the frame after
/// that. A first keyframe handed in at once was dropped (its encode wasted), and the frame
/// after it, finding the reference chain broken, had the pass-through ask for another keyframe
/// straight away. So until the pass-through has taken one with a rate, each capture hands in an
/// empty access unit instead: nothing is sent for it, and it carries the pass-through's rate
/// back to the source. The next capture is then the first keyframe, encoded at that rate.
enum StartGate {
    Waiting {
        since: Option<Instant>,
        /// Empty access units the pass-through had taken when the stream started.
        seen: u32,
    },
    /// Primed: the next capture is the first keyframe.
    Primed,
    Open,
}

impl StartGate {
    fn new() -> StartGate {
        StartGate::Waiting {
            since: None,
            seen: webrtc_sys::flux::primed_state().0,
        }
    }

    /// Notes the pass-through taking an empty access unit with a rate. Called before the rate
    /// requests are read: the pass-through hands its rate to the source before it notes the
    /// unit, so the rate is read in the same pass and the first keyframe is encoded at it.
    fn poll(&mut self) {
        if let StartGate::Waiting {
            since: Some(since),
            seen,
        } = *self
        {
            let (count, sending) = webrtc_sys::flux::primed_state();
            if count != seen && sending {
                log::info!(
                    "stream: pass-through up {} ms after the first capture",
                    since.elapsed().as_millis()
                );
                *self = StartGate::Primed;
            }
        }
    }

    /// Whether a capture may be encoded now; while not, it hands in an empty access unit (at
    /// the stream's `size`) in its place.
    fn ready(&mut self, shared: &Shared, size: (u32, u32), timestamp_us: i64) -> bool {
        let since = match self {
            StartGate::Open => return true,
            StartGate::Primed => {
                *self = StartGate::Open;
                return true;
            }
            StartGate::Waiting { since, .. } => *since.get_or_insert_with(Instant::now),
        };
        if since.elapsed() >= START_WAIT {
            log::warn!("stream: no pass-through after {START_WAIT:?}; sending anyway");
            *self = StartGate::Open;
            return true;
        }
        shared.video.capture_encoded_frame(&EncodedVideoFrame {
            codec: encoded_codec(shared.codec),
            payload: &[],
            timestamp_us,
            frame_type: EncodedFrameType::Delta,
            resolution: VideoResolution {
                width: size.0,
                height: size.1,
            },
            frame_metadata: None,
        });
        false
    }
}

/// Counters the pipeline keeps (read for [`super::StreamStats`]).
#[derive(Default)]
pub struct Counters {
    pub captured: AtomicU64,
    /// Frames the encode thread never saw: a newer one replaced them while the encoder was
    /// busy (capture outran the encoder).
    pub dropped_queue: AtomicU64,
    pub encoded: AtomicU64,
    pub sent: AtomicU64,
    /// Access units LiveKit's source refused.
    pub dropped_send: AtomicU64,
    pub bytes: AtomicU64,
    /// The network's latest target (bits/s) and the first one it gave.
    pub target_bps: AtomicU64,
    pub first_target_bps: AtomicU64,
    /// What the encoder runs at now.
    pub width: AtomicU32,
    pub height: AtomicU32,
    pub fps: AtomicU32,
    /// Encoder stats of the current session (sessions change with the resolution).
    pub encode_us_mean: AtomicU32,
    pub encode_us_max: AtomicU32,
    /// Frames the hardware encoder dropped: in earlier sessions, and in the current one.
    pub encoder_dropped: AtomicU64,
    pub encoder_dropped_session: AtomicU64,
}

/// One slot between capture and encode: the encode thread always takes the newest frame.
struct Slot {
    frames: Mutex<VecDeque<Frame>>,
    ready: Condvar,
}

pub struct PipelineConfig {
    pub codec: Codec,
    pub mode: ContentMode,
    /// The capture size (rung 0) and frame rate.
    pub size: (u32, u32),
    pub fps: u32,
    pub cap_bps: u64,
    pub start_rung: usize,
}

/// Everything the threads share.
struct Shared {
    stop: AtomicBool,
    secure: Arc<AtomicBool>,
    /// The home upload each copy of the stream may use, bits a second (0: no limit).
    upload_cap: Arc<AtomicU64>,
    slot: Slot,
    counters: Arc<Counters>,
    video: NativeVideoSource,
    codec: Codec,
    /// Signalled by the encoder callback: a frame came out.
    done: (Mutex<u64>, Condvar),
}

impl Shared {
    /// The newest capture, waiting up to 10 ms for one; the older ones the encoder never saw
    /// count as lost to it.
    fn newest_frame(&self) -> Option<Frame> {
        let mut q = self.slot.frames.lock().unwrap();
        if q.is_empty() {
            q = self
                .slot
                .ready
                .wait_timeout(q, Duration::from_millis(10))
                .unwrap()
                .0;
        }
        let newest = q.pop_back();
        for old in q.drain(..) {
            if !old.repeated {
                self.counters.dropped_queue.fetch_add(1, Ordering::Relaxed);
            }
        }
        newest
    }

    /// The network's target bitrate when WebRTC set a new one. The first one ends the stream's
    /// start bitrate (set around its publication), which has done its job.
    fn take_target(&self) -> Option<u64> {
        let rc = self.video.take_rate_control_request()?;
        let bps = rc.target_bitrate_bps;
        let c = &self.counters;
        if c.first_target_bps.load(Ordering::Relaxed) == 0 && bps > 0 {
            webrtc_sys::flux::set_video_start_bitrate(0);
            c.first_target_bps.store(bps, Ordering::Relaxed);
            log::info!("stream: first network target {} kbps", bps / 1000);
        }
        c.target_bps.store(bps, Ordering::Relaxed);
        Some(bps)
    }
}

pub struct Pipeline {
    shared: Arc<Shared>,
    capturer: Arc<Mutex<Box<dyn Capturer>>>,
    encode_thread: Option<std::thread::JoinHandle<()>>,
}

/// The frame sink the capturer is started with.
pub fn frame_sink(slot: &Arc<SlotHandle>) -> flux_stream::FrameSink {
    let slot = slot.clone();
    Box::new(move |frame: Frame| slot.push(frame))
}

/// The capture side's handle on the slot, available before the pipeline (the capturer must
/// exist first; the pipeline then attaches).
pub struct SlotHandle {
    inner: Mutex<Option<Arc<Shared>>>,
}

impl SlotHandle {
    pub fn new() -> Arc<SlotHandle> {
        Arc::new(SlotHandle {
            inner: Mutex::new(None),
        })
    }

    fn push(&self, frame: Frame) {
        let Some(shared) = self.inner.lock().unwrap().clone() else {
            return;
        };
        let c = &shared.counters;
        if !frame.repeated {
            c.captured.fetch_add(1, Ordering::Relaxed);
        }
        let mut q = shared.slot.frames.lock().unwrap();
        q.push_back(frame);
        // Two waiting is already one too many: the encoder is behind.
        while q.len() > 2 {
            let old = q.pop_front();
            if old.is_some_and(|f| !f.repeated) {
                c.dropped_queue.fetch_add(1, Ordering::Relaxed);
            }
        }
        drop(q);
        shared.slot.ready.notify_one();
    }
}

/// Converts captured f32 stereo into 10 ms i16 frames for the audio source.
pub fn audio_sink(source: NativeAudioSource, secure: Arc<AtomicBool>) -> flux_stream::AudioSink {
    let mut pending: Vec<i16> = Vec::with_capacity(960 * 4);
    Box::new(move |chunk: AudioChunk| {
        pending.extend(
            chunk
                .samples
                .iter()
                .map(|s| (s.clamp(-1.0, 1.0) * 32767.0) as i16),
        );
        let mut start = 0;
        while pending.len() - start >= 960 {
            let frame = &pending[start..start + 960];
            start += 960;
            if !secure.load(Ordering::Relaxed) {
                continue;
            }
            let frame = AudioFrame {
                data: Cow::Borrowed(frame),
                sample_rate: 48_000,
                num_channels: 2,
                samples_per_channel: 480,
            };
            // With no queue the source delivers synchronously: done on the first poll.
            let mut fut = pin!(source.capture_frame(&frame));
            let _ = fut.as_mut().poll(&mut Context::from_waker(Waker::noop()));
        }
        pending.drain(..start);
    })
}

fn encoded_codec(c: Codec) -> EncodedVideoCodec {
    match c {
        Codec::H264 => EncodedVideoCodec::H264,
        Codec::Hevc => EncodedVideoCodec::H265,
        Codec::Av1 => EncodedVideoCodec::AV1,
    }
}

impl Pipeline {
    /// Starts the encode thread for an already running capturer whose frames go to `slot`.
    pub fn start(
        config: PipelineConfig,
        video: NativeVideoSource,
        capturer: Box<dyn Capturer>,
        slot: &Arc<SlotHandle>,
        secure: Arc<AtomicBool>,
        upload_cap: Arc<AtomicU64>,
        counters: Arc<Counters>,
    ) -> Result<Pipeline, String> {
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            secure,
            upload_cap,
            slot: Slot {
                frames: Mutex::new(VecDeque::new()),
                ready: Condvar::new(),
            },
            counters,
            video,
            codec: config.codec,
            done: (Mutex::new(0), Condvar::new()),
        });
        *slot.inner.lock().unwrap() = Some(shared.clone());
        let capturer = Arc::new(Mutex::new(capturer));
        let mut ladder = Ladder::new(
            config.mode,
            config.codec,
            config.size,
            config.fps,
            config.cap_bps,
            config.start_rung,
        );
        let encoder = open_encoder(&shared, &mut ladder, config.mode)?;
        let s2 = shared.clone();
        let c2 = capturer.clone();
        let mode = config.mode;
        let encode_thread = std::thread::Builder::new()
            .name("flux-stream-encode".into())
            .spawn(move || encode_loop(s2, c2, ladder, encoder, mode))
            .map_err(|e| e.to_string())?;
        Ok(Pipeline {
            shared,
            capturer,
            encode_thread: Some(encode_thread),
        })
    }

    pub fn stop(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
        self.shared.slot.ready.notify_all();
        self.capturer.lock().unwrap().stop();
        if let Some(t) = self.encode_thread.take() {
            let _ = t.join();
        }
        self.shared.slot.frames.lock().unwrap().clear();
    }
}

impl Drop for Pipeline {
    fn drop(&mut self) {
        self.stop();
    }
}

fn new_encoder(
    shared: &Arc<Shared>,
    ladder: &Ladder,
    mode: ContentMode,
) -> Result<Box<dyn Encoder>, String> {
    let (width, height) = ladder.size();
    let c = &shared.counters;
    c.width.store(width, Ordering::Relaxed);
    c.height.store(height, Ordering::Relaxed);
    c.fps.store(ladder.fps(), Ordering::Relaxed);
    let config = EncoderConfig {
        codec: shared.codec,
        width,
        height,
        fps: ladder.fps(),
        bitrate_bps: ladder.bps(),
        mode,
        keyframe_interval: KEYFRAME_INTERVAL,
    };
    let s2 = shared.clone();
    flux_stream::platform::create_encoder(&config, Box::new(move |f| on_encoded(&s2, f)))
        .map_err(|e| e.to_string())
}

/// A session at the ladder's size or, where none opens there, at the largest smaller rung that
/// does; the sizes that failed are given up for the rest of the stream.
fn open_encoder(
    shared: &Arc<Shared>,
    ladder: &mut Ladder,
    mode: ContentMode,
) -> Result<Box<dyn Encoder>, String> {
    loop {
        match new_encoder(shared, ladder, mode) {
            Ok(e) => return Ok(e),
            Err(e) => {
                let (w, h) = ladder.size();
                if !ladder.give_up_size() {
                    return Err(e);
                }
                let (nw, nh) = ladder.size();
                log::warn!("stream: no encoder at {w}x{h} ({e}); {nw}x{nh} from now on");
            }
        }
    }
}

/// The encoder's callback thread: hand the access unit to LiveKit.
fn on_encoded(shared: &Shared, f: EncodedFrame) {
    let c = &shared.counters;
    c.encoded.fetch_add(1, Ordering::Relaxed);
    c.bytes.fetch_add(f.data.len() as u64, Ordering::Relaxed);
    if f.keyframe {
        log::info!(
            "stream: keyframe {}x{}, {} KB",
            f.width,
            f.height,
            f.data.len() / 1024
        );
    }
    if shared.secure.load(Ordering::Relaxed) {
        let ok = shared.video.capture_encoded_frame(&EncodedVideoFrame {
            codec: encoded_codec(f.codec),
            payload: &f.data,
            timestamp_us: f.timestamp_us,
            frame_type: if f.keyframe {
                EncodedFrameType::Key
            } else {
                EncodedFrameType::Delta
            },
            resolution: VideoResolution {
                width: f.width,
                height: f.height,
            },
            frame_metadata: None,
        });
        if ok {
            c.sent.fetch_add(1, Ordering::Relaxed);
        } else {
            c.dropped_send.fetch_add(1, Ordering::Relaxed);
        }
    }
    let (lock, cv) = &shared.done;
    *lock.lock().unwrap() += 1;
    cv.notify_all();
}

fn encode_loop(
    shared: Arc<Shared>,
    capturer: Arc<Mutex<Box<dyn Capturer>>>,
    mut ladder: Ladder,
    mut encoder: Box<dyn Encoder>,
    mode: ContentMode,
) {
    let period = Duration::from_secs_f64(1.0 / ladder.fps().max(1) as f64);
    let rt = crate::rt::promote_current_thread(crate::rt::RtParams {
        period,
        computation: Duration::from_millis(2),
        constraint: period,
    });
    log::info!("stream encode thread: {rt}");
    webrtc_sys::flux::take_urgent_keyframe();
    let c = shared.counters.clone();
    // A keyframe the stream needs now (its start, a new rung, a broken chain) and one a viewer
    // asked for (sent at most every KEY_SPACING).
    let mut must_key = true;
    let mut want_key = false;
    let mut last_key_at: Option<Instant> = None;
    let mut key_asked_at: Option<Instant> = None;
    let mut next_due_us: i64 = i64::MIN;
    let source_fps = ladder.fps();
    let mut last_stats = Instant::now();
    let mut last_bytes = 0u64;
    // Counters at the last stats tick: frames captured, frames replaced unseen (the encoder
    // was full), access units out.
    let (mut last_captured, mut last_busy, mut last_encoded) = (0u64, 0u64, 0u64);
    // Frames the current encoder session had dropped at the last check.
    let mut session_dropped = 0u64;
    let mut session_started = Instant::now();
    let mut done_seen = 0u64;
    let mut gate = StartGate::new();
    // The upload cap the ladder has.
    let mut upload_cap = 0u64;
    loop {
        if shared.stop.load(Ordering::Relaxed) {
            break;
        }
        // 1. At most MAX_IN_FLIGHT frames in the encoder.
        let st = encoder.stats();
        let in_flight = st
            .frames_in
            .saturating_sub(st.frames_out + st.frames_dropped);
        if in_flight >= MAX_IN_FLIGHT {
            let (lock, cv) = &shared.done;
            let mut n = lock.lock().unwrap();
            if *n == done_seen {
                n = cv.wait_timeout(n, Duration::from_millis(2)).unwrap().0;
            }
            done_seen = *n;
            continue;
        }

        // 2. Requests from WebRTC: the network's rate, keyframes for viewers.
        let now = Instant::now();
        gate.poll();
        let mut change = Change::None;
        let cap = shared.upload_cap.load(Ordering::Relaxed);
        if cap != upload_cap {
            upload_cap = cap;
            change = ladder.set_upload_cap(cap, now);
        }
        // A new rung is applied before anything else changes (the estimate waits its turn).
        if !matches!(change, Change::Resize { .. }) {
            if let Some(bps) = shared.take_target().filter(|&bps| bps > 0) {
                change = ladder.on_target(bps, now);
            }
        }
        if shared.video.take_keyframe_request() {
            log::info!("stream: keyframe requested");
            want_key = true;
            key_asked_at = Some(now);
        }
        // The pass-through lost its reference chain (its first frames, or a frame WebRTC
        // dropped): nothing is sent until a keyframe, so no spacing.
        if webrtc_sys::flux::take_urgent_keyframe() && !must_key {
            log::info!("stream: keyframe needed (chain broken before the pass-through)");
            must_key = true;
            key_asked_at = Some(now);
        }
        if last_stats.elapsed() >= Duration::from_secs(1) {
            let secs = last_stats.elapsed().as_secs_f64();
            last_stats = Instant::now();
            let bytes = c.bytes.load(Ordering::Relaxed);
            ladder.set_output(((bytes - last_bytes) as f64 * 8.0 / secs) as u64);
            last_bytes = bytes;
            let st = encoder.stats();
            c.encode_us_mean.store(st.encode_us_mean, Ordering::Relaxed);
            c.encode_us_max.store(st.encode_us_max, Ordering::Relaxed);
            c.encoder_dropped_session
                .store(st.frames_dropped, Ordering::Relaxed);
            // The encoder's time per frame as throughput: with frames in flight together, a
            // frame's own time over the frames in flight; once frames are lost to it being
            // full, what it actually gets through.
            let captured = c.captured.load(Ordering::Relaxed);
            let busy = c.dropped_queue.load(Ordering::Relaxed);
            let encoded = c.encoded.load(Ordering::Relaxed);
            let (captured_n, busy_n, encoded_n) = (
                captured - last_captured,
                busy - last_busy,
                encoded - last_encoded,
            );
            (last_captured, last_busy, last_encoded) = (captured, busy, encoded);
            let per_frame_us = if busy_n * 20 > captured_n.max(1) && encoded_n > 0 {
                (secs * 1e6 / encoded_n as f64) as u32
            } else {
                st.encode_us_mean / MAX_IN_FLIGHT as u32
            };
            // A new session's first frames include its warm-up (tens of ms): judge its speed
            // once it has run for a while.
            if matches!(change, Change::None) && session_started.elapsed() > Duration::from_secs(2)
            {
                let frames = (encoded_n as f64 / secs).round() as u32;
                change = ladder.on_encode_time(per_frame_us, frames, now);
            }
            // Frames the encoder dropped to stay within the target outrank a rate update.
            let dropped = st.frames_dropped.saturating_sub(session_dropped);
            session_dropped = st.frames_dropped;
            if !matches!(change, Change::Resize { .. }) {
                match ladder.on_encoder_drops(dropped, now) {
                    Change::None => {}
                    c => change = c,
                }
            }
        }
        match change {
            Change::None => {}
            Change::Rate { bps, fps } => {
                if let Err(e) = encoder.set_rate(bps, fps) {
                    log::warn!("stream: encoder rate change failed: {e}");
                }
                c.fps.store(fps, Ordering::Relaxed);
            }
            Change::Resize { width, height, .. } => {
                log::info!(
                    "stream: {width}x{height} at {} fps, {} kbps",
                    ladder.fps(),
                    ladder.bps() / 1000
                );
                let dropped = encoder.stats().frames_dropped;
                match open_encoder(&shared, &mut ladder, mode) {
                    // The old session (nothing in flight) is flushed and closed here.
                    Ok(e) => encoder = e,
                    Err(e) => {
                        log::error!("stream: no encoder at {width}x{height}: {e}");
                        break;
                    }
                }
                c.encoder_dropped.fetch_add(dropped, Ordering::Relaxed);
                c.encoder_dropped_session.store(0, Ordering::Relaxed);
                session_dropped = 0;
                session_started = Instant::now();
                must_key = true;
                key_asked_at = Some(now);
                done_seen = *shared.done.0.lock().unwrap();
            }
        }

        // 3. The newest frame.
        let frame = shared.newest_frame();
        let Some(frame) = frame else {
            // A still screen and a viewer waiting for a keyframe: have the last frame again.
            if (want_key || must_key)
                && key_asked_at.is_some_and(|t| t.elapsed() > Duration::from_millis(30))
            {
                capturer.lock().unwrap().request_repeat();
                key_asked_at = Some(Instant::now());
            }
            continue;
        };

        // 4. A frame rate below the source's (Detail mode, or an encoder too slow for it):
        //    frames on a fixed schedule, never a keyframe skipped.
        let fps = ladder.fps().max(1);
        let interval_us = 1_000_000 / fps as i64;
        let decimate = fps < source_fps;
        if decimate
            && !(want_key || must_key)
            && next_due_us != i64::MIN
            && frame.timestamp_us + interval_us / 4 < next_due_us
        {
            continue;
        }
        if !shared.secure.load(Ordering::Relaxed) {
            must_key = true;
            continue;
        }
        if !gate.ready(&shared, ladder.size(), frame.timestamp_us) {
            // A still screen sends no frames: have the last one again for the first keyframe.
            key_asked_at = key_asked_at.or(Some(now));
            continue;
        }

        // 5. Encode.
        done_seen = *shared.done.0.lock().unwrap();
        let key = must_key
            || (want_key && last_key_at.is_none_or(|t| now.duration_since(t) >= KEY_SPACING));
        match encoder.encode(&frame, key) {
            Ok(()) => {
                if key {
                    if !must_key {
                        ladder.on_keyframe(now);
                    }
                    must_key = false;
                    want_key = false;
                    last_key_at = Some(now);
                    key_asked_at = None;
                }
                next_due_us =
                    if next_due_us == i64::MIN || next_due_us + interval_us < frame.timestamp_us {
                        frame.timestamp_us + interval_us
                    } else {
                        next_due_us + interval_us
                    };
            }
            Err(e) => log::warn!("stream: encode failed: {e}"),
        }
    }
    drop(capturer);
    let dropped = encoder.stats().frames_dropped;
    drop(encoder);
    c.encoder_dropped.fetch_add(dropped, Ordering::Relaxed);
    c.encoder_dropped_session.store(0, Ordering::Relaxed);
}
