//! The stream's media path: capture -> encode -> LiveKit's encoded source, on dedicated
//! threads.
//!
//! ```text
//! capture thread (ScreenCaptureKit's queue)
//!     -> frame slot (newest wins; a frame replaced unseen is counted, never silent)
//! encode thread (real-time priority): rate and keyframe requests from WebRTC, the ladder,
//!     one frame in the hardware encoder at a time
//! encoder callback thread (VideoToolbox's): access unit -> NativeVideoSource::capture_encoded_frame
//! lower layer's encoder (the same frames, a smaller size): its access unit goes in with the
//!     top one's for the same picture, on the simulcast stream below it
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

use super::ladder::{low_layer, rungs, Change, Held, Ladder};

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

/// How much shorter than a frame interval two frames' timestamps may be ([`even_timestamp`]).
const EVEN_SLACK_US: i64 = 1_000;

/// The timestamp a frame goes out with: its own, or no less than a frame interval (less
/// [`EVEN_SLACK_US`]) after the one before, and at most half an interval later than its own.
///
/// Frames carry the time they were on screen, which is on the display's refreshes: content at 60
/// fps on a 120 Hz panel lands 8, 17 or 25 ms apart (a 144 Hz game sampled at 60 on 240 Hz, 13,
/// 17 or 21). A viewer's video renders frames at their timestamps and shows at most one per
/// refresh of its own display, so two frames stamped 8 ms apart fall in one 60 Hz refresh and
/// one of them is never shown. Measured (a 60 fps pattern on a 120 Hz panel, a Chromium viewer):
/// 60 decoded a second, 56.1 shown, 140 gaps of two refreshes in 30 s. Each frame is content
/// drawn a frame apart, so on an even clock each gets a refresh of its own.
pub(crate) fn even_timestamp(own_us: i64, previous_us: Option<i64>, interval_us: i64) -> i64 {
    let Some(previous) = previous_us else {
        return own_us;
    };
    let even = (previous + interval_us - EVEN_SLACK_US).min(own_us + interval_us / 2);
    own_us.max(even).max(previous + 1)
}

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
    /// The size frames are captured at now (a window resized changes it).
    pub capture_width: AtomicU32,
    pub capture_height: AtomicU32,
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
    /// Keyframes out of the encoder.
    pub keyframes: AtomicU64,
    /// What holds the stream under its preset (the ladder's word for it).
    pub held: Mutex<Held>,
    /// The lower simulcast layer (docs/STREAMING.md, "Layers"): its size (0 without one), access
    /// units out of its encoder and sent with the picture above them, their bytes, WebRTC's
    /// bitrate for it, and its access units lost (dropped by its encoder, or out too late).
    pub low_width: AtomicU32,
    pub low_height: AtomicU32,
    pub low_encoded: AtomicU64,
    pub low_sent: AtomicU64,
    pub low_bytes: AtomicU64,
    pub low_target_bps: AtomicU64,
    pub low_lost: AtomicU64,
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
    /// The lower simulcast layer's size and bitrate, when the publication has one.
    pub low: Option<((u32, u32), u64)>,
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
    /// Signalled by the encoder callbacks: a frame came out.
    done: (Mutex<u64>, Condvar),
    /// With a lower layer: pictures whose access units are on their way, in order.
    pairs: Option<Mutex<VecDeque<Pair>>>,
}

/// A picture's access units on their way out: the top layer's and the lower layer's go to WebRTC
/// together (`webrtc_sys::flux::set_lower_layer`), whichever encoder finishes second sending both.
struct Pair {
    timestamp_us: i64,
    top: Option<EncodedFrame>,
    low: Option<EncodedFrame>,
    /// Whether each encoder took the frame, so an access unit is coming.
    top_coming: bool,
    low_coming: bool,
    since: Instant,
}

/// How long a picture waits for its other layer before it goes without it.
const PAIR_WAIT: Duration = Duration::from_millis(100);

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

    /// The network's target bitrate when WebRTC set a new one (with a lower layer, the top
    /// layer's share of it). The first one ends the stream's start bitrate (set around its
    /// publication), which has done its job.
    fn take_target(&self) -> Option<u64> {
        let rc = self.video.take_rate_control_request()?;
        let layers = webrtc_sys::flux::layer_count();
        let bps = if self.pairs.is_some() && layers >= 2 {
            u64::from(webrtc_sys::flux::layer_rate_bps(
                webrtc_sys::flux::TOP_LAYER,
            ))
        } else {
            rc.target_bitrate_bps
        };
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
            pairs: config.low.map(|_| Mutex::new(VecDeque::new())),
        });
        *slot.inner.lock().unwrap() = Some(shared.clone());
        let counters = &shared.counters;
        counters
            .capture_width
            .store(config.size.0, Ordering::Relaxed);
        counters
            .capture_height
            .store(config.size.1, Ordering::Relaxed);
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
        let low = config.low.and_then(|(size, bps)| {
            match new_low_encoder(&shared, size, bps, config.fps, config.mode) {
                Ok(encoder) => Some(LowLayer {
                    encoder,
                    cap_bps: bps,
                    rate_bps: 0,
                    must_key: true,
                    want_key: false,
                    last_key_at: None,
                }),
                Err(e) => {
                    log::warn!(
                        "stream: no encoder for the lower layer at {}x{} ({e}); one layer",
                        size.0,
                        size.1
                    );
                    None
                }
            }
        });
        let s2 = shared.clone();
        let c2 = capturer.clone();
        let mode = config.mode;
        let encode_thread = std::thread::Builder::new()
            .name("flux-stream-encode".into())
            .spawn(move || encode_loop(s2, c2, ladder, encoder, low, mode, config.size))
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

/// The lower layer's encoder session: the same frames, scaled to `size` by the encoder.
fn new_low_encoder(
    shared: &Arc<Shared>,
    size: (u32, u32),
    bps: u64,
    fps: u32,
    mode: ContentMode,
) -> Result<Box<dyn Encoder>, String> {
    let c = &shared.counters;
    c.low_width.store(size.0, Ordering::Relaxed);
    c.low_height.store(size.1, Ordering::Relaxed);
    let config = EncoderConfig {
        codec: shared.codec,
        width: size.0,
        height: size.1,
        fps,
        bitrate_bps: bps,
        mode,
        keyframe_interval: KEYFRAME_INTERVAL,
    };
    let s2 = shared.clone();
    flux_stream::platform::create_encoder(&config, Box::new(move |f| on_encoded_low(&s2, f)))
        .map_err(|e| e.to_string())
}

/// The lower simulcast layer's encoder on the encode thread: its bitrate (WebRTC's share for it,
/// within `cap_bps`; 0 while WebRTC leaves the layer out) and its keyframes.
struct LowLayer {
    encoder: Box<dyn Encoder>,
    cap_bps: u64,
    rate_bps: u64,
    must_key: bool,
    want_key: bool,
    last_key_at: Option<Instant>,
}

/// Frames in an encoder now (taken and not yet out or dropped).
fn in_flight(encoder: &dyn Encoder) -> u64 {
    let st = encoder.stats();
    st.frames_in
        .saturating_sub(st.frames_out + st.frames_dropped)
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

/// The encoder's callback thread: hand the access unit to LiveKit (with a lower layer, once the
/// lower layer's for the same picture is out too).
fn on_encoded(shared: &Shared, f: EncodedFrame) {
    let c = &shared.counters;
    c.encoded.fetch_add(1, Ordering::Relaxed);
    c.bytes.fetch_add(f.data.len() as u64, Ordering::Relaxed);
    if f.keyframe {
        c.keyframes.fetch_add(1, Ordering::Relaxed);
        log::info!(
            "stream: keyframe {}x{}, {} KB",
            f.width,
            f.height,
            f.data.len() / 1024
        );
    }
    match &shared.pairs {
        None => send(shared, &f, None),
        Some(pairs) => {
            let mut q = pairs.lock().unwrap();
            match q
                .iter_mut()
                .find(|p| p.timestamp_us == f.timestamp_us && p.top.is_none())
            {
                Some(p) => p.top = Some(f),
                // Not a frame the encode thread handed in (it always registers one first).
                None => send(shared, &f, None),
            }
            flush_pairs(shared, &mut q);
        }
    }
    let (lock, cv) = &shared.done;
    *lock.lock().unwrap() += 1;
    cv.notify_all();
}

/// The lower layer's encoder callback: its access unit waits for the top one's.
fn on_encoded_low(shared: &Shared, f: EncodedFrame) {
    let c = &shared.counters;
    c.low_encoded.fetch_add(1, Ordering::Relaxed);
    c.low_bytes
        .fetch_add(f.data.len() as u64, Ordering::Relaxed);
    if let Some(pairs) = &shared.pairs {
        let mut q = pairs.lock().unwrap();
        match q
            .iter_mut()
            .find(|p| p.timestamp_us == f.timestamp_us && p.low.is_none())
        {
            Some(p) => p.low = Some(f),
            None => {
                c.low_lost.fetch_add(1, Ordering::Relaxed);
            }
        }
        flush_pairs(shared, &mut q);
    }
    let (lock, cv) = &shared.done;
    *lock.lock().unwrap() += 1;
    cv.notify_all();
}

/// Sends every picture at the front whose access units are all out, or no longer coming: each
/// encoder hands its access units out in order, so one out for a later picture means this
/// picture's from that encoder was dropped; and none waits longer than [`PAIR_WAIT`].
fn flush_pairs(shared: &Shared, q: &mut VecDeque<Pair>) {
    loop {
        let ready = match q.front() {
            None => return,
            Some(front) => {
                let stale = front.since.elapsed() > PAIR_WAIT;
                let later_top = q.iter().skip(1).any(|p| p.top.is_some());
                let later_low = q.iter().skip(1).any(|p| p.low.is_some());
                (front.top.is_some() || !front.top_coming || later_top || stale)
                    && (front.low.is_some() || !front.low_coming || later_low || stale)
            }
        };
        if !ready {
            return;
        }
        let Some(pair) = q.pop_front() else {
            return;
        };
        let c = &shared.counters;
        if pair.low_coming && pair.low.is_none() {
            c.low_lost.fetch_add(1, Ordering::Relaxed);
        }
        match pair.top {
            Some(top) => send(shared, &top, pair.low.as_ref()),
            None => {
                if pair.low.is_some() {
                    c.low_lost.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    }
}

/// Hands a picture's access unit (and its lower layer's) to LiveKit, while the stream is known to
/// be end-to-end encrypted.
fn send(shared: &Shared, f: &EncodedFrame, low: Option<&EncodedFrame>) {
    if !shared.secure.load(Ordering::Relaxed) {
        return;
    }
    let c = &shared.counters;
    if let Some(l) = low {
        webrtc_sys::flux::set_lower_layer(&l.data, l.keyframe, l.width, l.height);
    }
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
    if low.is_some() {
        // Taken by the frame above; cleared in case it never got that far.
        webrtc_sys::flux::set_lower_layer(&[], false, 0, 0);
        if ok {
            c.low_sent.fetch_add(1, Ordering::Relaxed);
        }
    }
    if ok {
        c.sent.fetch_add(1, Ordering::Relaxed);
    } else {
        c.dropped_send.fetch_add(1, Ordering::Relaxed);
    }
}

/// An encoder refused the frame at `timestamp_us`: its access unit is not coming.
fn not_coming(shared: &Shared, timestamp_us: i64, mark: impl Fn(&mut Pair)) {
    if let Some(pairs) = &shared.pairs {
        let mut q = pairs.lock().unwrap();
        if let Some(p) = q.iter_mut().find(|p| p.timestamp_us == timestamp_us) {
            mark(p);
        }
        flush_pairs(shared, &mut q);
    }
}

fn encode_loop(
    shared: Arc<Shared>,
    capturer: Arc<Mutex<Box<dyn Capturer>>>,
    mut ladder: Ladder,
    mut encoder: Box<dyn Encoder>,
    mut low: Option<LowLayer>,
    mode: ContentMode,
    mut source_size: (u32, u32),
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
    // The timestamp the last frame went into the encoder with (`even_timestamp`).
    let mut last_out_us: Option<i64> = None;
    // The target changed size: the new size, for the ladder and the encoders (both layers).
    let mut new_source: Option<(u32, u32)> = None;
    let mut low_follows = false;
    loop {
        if shared.stop.load(Ordering::Relaxed) {
            break;
        }
        // 1. At most MAX_IN_FLIGHT frames in each encoder.
        let busy = in_flight(encoder.as_ref()) >= MAX_IN_FLIGHT
            || low
                .as_ref()
                .is_some_and(|l| in_flight(l.encoder.as_ref()) >= MAX_IN_FLIGHT);
        if busy {
            if let Some(pairs) = &shared.pairs {
                flush_pairs(&shared, &mut pairs.lock().unwrap());
            }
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
        if let Some(size) = new_source.take() {
            change = ladder.set_source(size, now);
            low_follows = true;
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
        // The lower layer: WebRTC's bitrate for it (0 while it leaves the layer out) and its
        // keyframes, asked for by the server on its own stream.
        if let Some(l) = low.as_mut() {
            if webrtc_sys::flux::layer_count() >= 2 {
                let rate = u64::from(webrtc_sys::flux::layer_rate_bps(
                    webrtc_sys::flux::LOWER_LAYER,
                ));
                if rate != l.rate_bps {
                    l.rate_bps = rate;
                    c.low_target_bps.store(rate, Ordering::Relaxed);
                    if rate > 0 {
                        if let Err(e) = l.encoder.set_rate(rate.min(l.cap_bps), ladder.fps()) {
                            log::warn!("stream: lower layer rate change failed: {e}");
                        }
                    }
                }
                let (asked, urgent) =
                    webrtc_sys::flux::take_layer_keyframe(webrtc_sys::flux::LOWER_LAYER);
                l.must_key |= urgent;
                l.want_key |= asked;
            }
        }
        if last_stats.elapsed() >= Duration::from_secs(1) {
            let secs = last_stats.elapsed().as_secs_f64();
            last_stats = Instant::now();
            let bytes = c.bytes.load(Ordering::Relaxed);
            ladder.set_output(((bytes - last_bytes) as f64 * 8.0 / secs) as u64);
            last_bytes = bytes;
            *c.held.lock().unwrap() = ladder.held();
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
                // The lower layer follows a target of a new shape too.
                if std::mem::take(&mut low_follows) {
                    if let Some(l) = low.as_mut() {
                        let size =
                            low_layer(shared.codec, source_size, ladder.fps(), ladder.preset_bps())
                                .map(|(size, _)| size)
                                .unwrap_or_else(|| {
                                    *rungs(source_size.0, source_size.1)
                                        .last()
                                        .unwrap_or(&source_size)
                                });
                        let rate = if l.rate_bps > 0 {
                            l.rate_bps.min(l.cap_bps)
                        } else {
                            l.cap_bps
                        };
                        match new_low_encoder(&shared, size, rate, ladder.fps(), mode) {
                            Ok(e) => {
                                c.low_lost
                                    .fetch_add(l.encoder.stats().frames_dropped, Ordering::Relaxed);
                                l.encoder = e;
                                l.must_key = true;
                            }
                            Err(e) => log::warn!(
                                "stream: no encoder for the lower layer at {}x{}: {e}",
                                size.0,
                                size.1
                            ),
                        }
                    }
                }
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
        // The target changed size (a window resized, frames now at the size for its new shape):
        // the frame waits for encoder sessions of that shape. Encoding it in the old session would
        // stretch it to the old shape.
        if (frame.width, frame.height) != source_size && !frame.repeated {
            source_size = (frame.width, frame.height);
            c.capture_width.store(frame.width, Ordering::Relaxed);
            c.capture_height.store(frame.height, Ordering::Relaxed);
            log::info!("stream: the target is {}x{} now", frame.width, frame.height);
            new_source = Some(source_size);
            shared.slot.frames.lock().unwrap().push_front(frame);
            continue;
        }
        if (frame.width, frame.height) != source_size {
            // A repeat of a frame from before the change.
            continue;
        }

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

        // 5. Encode, on an even clock; the lower layer from the same frame, while WebRTC sends it.
        let mut frame = frame;
        frame.timestamp_us = even_timestamp(frame.timestamp_us, last_out_us, interval_us);
        done_seen = *shared.done.0.lock().unwrap();
        let key = must_key
            || (want_key && last_key_at.is_none_or(|t| now.duration_since(t) >= KEY_SPACING));
        let low_now = low.as_ref().is_some_and(|l| l.rate_bps > 0);
        if let Some(pairs) = &shared.pairs {
            pairs.lock().unwrap().push_back(Pair {
                timestamp_us: frame.timestamp_us,
                top: None,
                low: None,
                top_coming: true,
                low_coming: low_now,
                since: Instant::now(),
            });
        }
        let top_result = encoder.encode(&frame, key);
        if low_now {
            if let Some(l) = low.as_mut() {
                let lkey = l.must_key
                    || (l.want_key
                        && l.last_key_at
                            .is_none_or(|t| now.duration_since(t) >= KEY_SPACING));
                match l.encoder.encode(&frame, lkey) {
                    Ok(()) => {
                        if lkey {
                            l.must_key = false;
                            l.want_key = false;
                            l.last_key_at = Some(now);
                        }
                    }
                    Err(e) => {
                        log::warn!("stream: lower layer encode failed: {e}");
                        not_coming(&shared, frame.timestamp_us, |p| p.low_coming = false);
                    }
                }
            }
        }
        if top_result.is_err() {
            not_coming(&shared, frame.timestamp_us, |p| p.top_coming = false);
        }
        match top_result {
            Ok(()) => {
                last_out_us = Some(frame.timestamp_us);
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
    if let Some(l) = low.take() {
        c.low_lost
            .fetch_add(l.encoder.stats().frames_dropped, Ordering::Relaxed);
    }
    c.encoder_dropped.fetch_add(dropped, Ordering::Relaxed);
    c.encoder_dropped_session.store(0, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::even_timestamp;

    #[test]
    fn frames_go_out_on_an_even_clock() {
        let i = 16_667;
        // 60 fps content on a 120 Hz panel: 8, 25, 17, 8 ms apart on screen.
        let shown = [0, 8_333, 33_333, 50_000, 58_333, 75_000];
        let mut previous = None;
        let out: Vec<i64> = shown
            .iter()
            .map(|&t| {
                let e = even_timestamp(t, previous, i);
                previous = Some(e);
                e
            })
            .collect();
        assert_eq!(out, vec![0, 15_667, 33_333, 50_000, 65_667, 81_334]);
        // Never more than half a frame later than the frame's own time, and always after the one
        // before (a burst after a still spell).
        assert_eq!(even_timestamp(100_000, Some(99_000), i), 108_333);
        assert_eq!(even_timestamp(100_000, Some(100_000), i), 108_333);
        assert_eq!(even_timestamp(100_000, Some(120_000), i), 120_001);
        // Frames already a frame apart keep their own times.
        assert_eq!(even_timestamp(200_000, Some(183_333), i), 200_000);
        assert_eq!(even_timestamp(200_000, None, i), 200_000);
    }
}
