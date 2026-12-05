//! The stream's media path: capture -> encode -> LiveKit's encoded source, on dedicated
//! threads.
//!
//! ```text
//! capture thread (ScreenCaptureKit's queue / the synthetic source)
//!     -> frame slot (newest wins; a frame replaced unseen is counted, never silent)
//! encode thread (real-time priority): rate and keyframe requests from WebRTC, the ladder,
//!     one frame in the hardware encoder at a time
//! encoder callback thread (VideoToolbox's): access unit -> NativeVideoSource::capture_encoded_frame
//! audio (ScreenCaptureKit's audio queue): 10 ms stereo chunks -> NativeAudioSource
//! ```
//!
//! With simulcast (`PipelineConfig::layers`) each capture goes to one encoder session per
//! layer (VideoToolbox scales on the GPU); once every layer is out, the encode thread hands
//! them to the source together, and WebRTC sends each as its own RTP stream. Each layer
//! follows its share of the network's estimate; a layer no viewer takes (or the network
//! cannot carry) is not encoded at all.
//!
//! Nothing is sent until the publications are known to be end-to-end encrypted (`secure`).

use std::borrow::Cow;
use std::collections::VecDeque;
use std::future::Future;
use std::pin::pin;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Poll, Waker};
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
    /// `FLUX_STREAM_PRIME=0` starts open, as before the gate (for measurements).
    fn new() -> StartGate {
        if std::env::var("FLUX_STREAM_PRIME").as_deref() == Ok("0") {
            return StartGate::Open;
        }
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
    pub repeated: AtomicU64,
    /// Frames the encode thread never saw: a newer one replaced them while the encoder was
    /// busy (capture outran the encoder).
    pub dropped_queue: AtomicU64,
    /// Frames skipped on purpose: Detail mode's lower frame rate.
    pub skipped_rate: AtomicU64,
    /// Frames not encoded because the tracks were not (yet) known to be encrypted.
    pub skipped_insecure: AtomicU64,
    pub submitted: AtomicU64,
    pub encoded: AtomicU64,
    pub sent: AtomicU64,
    /// Access units LiveKit's source refused.
    pub dropped_send: AtomicU64,
    pub bytes: AtomicU64,
    pub keyframes: AtomicU64,
    pub keyframe_requests: AtomicU64,
    pub resolution_changes: AtomicU64,
    pub encoder_errors: AtomicU64,
    pub audio_frames: AtomicU64,
    /// The network's latest target (bits/s) and the first one it gave.
    pub target_bps: AtomicU64,
    pub first_target_bps: AtomicU64,
    /// What the encoder runs at now.
    pub width: AtomicU32,
    pub height: AtomicU32,
    pub fps: AtomicU32,
    pub encoder_bps: AtomicU64,
    /// Encoder stats of the current session (sessions change with the resolution).
    pub encode_us_mean: AtomicU32,
    pub encode_us_max: AtomicU32,
    /// Frames the hardware encoder dropped: in earlier sessions, and in the current one.
    pub encoder_dropped: AtomicU64,
    pub encoder_dropped_session: AtomicU64,
    pub last_capture_us: AtomicI64,
    /// Simulcast, per layer (smallest first): target (bits/s, 0: paused), output over the
    /// last second (bytes, running), time in the encoder per frame (mean over the last
    /// second).
    pub layer_target_bps: [AtomicU64; MAX_LAYERS],
    pub layer_bytes: [AtomicU64; MAX_LAYERS],
    pub layer_encode_us: [AtomicU32; MAX_LAYERS],
    pub layer_dropped: [AtomicU64; MAX_LAYERS],
}

/// Most simulcast layers a stream has.
pub const MAX_LAYERS: usize = 3;

/// One simulcast layer: its size and its bitrate ceiling.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LayerConfig {
    pub width: u32,
    pub height: u32,
    pub max_bps: u64,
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
    /// Simulcast layers, smallest first (the last is the capture size); empty for one layer
    /// that follows the ladder.
    pub layers: Vec<LayerConfig>,
}

/// Everything the threads share.
struct Shared {
    stop: AtomicBool,
    secure: Arc<AtomicBool>,
    slot: Slot,
    counters: Arc<Counters>,
    video: NativeVideoSource,
    codec: Codec,
    /// Signalled by the encoder callback: a frame came out.
    done: (Mutex<u64>, Condvar),
    /// Simulcast: the layers of the capture in the encoders, as they come out.
    assembly: Mutex<Vec<(u8, EncodedFrame)>>,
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
        if frame.repeated {
            c.repeated.fetch_add(1, Ordering::Relaxed);
        } else {
            c.captured.fetch_add(1, Ordering::Relaxed);
            c.last_capture_us
                .store(flux_stream::now_us(), Ordering::Relaxed);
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
pub fn audio_sink(
    source: NativeAudioSource,
    secure: Arc<AtomicBool>,
    counters: Arc<Counters>,
) -> flux_stream::AudioSink {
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
            let mut cx = Context::from_waker(Waker::noop());
            if matches!(fut.as_mut().poll(&mut cx), Poll::Ready(Ok(()))) {
                counters.audio_frames.fetch_add(1, Ordering::Relaxed);
            }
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
        counters: Arc<Counters>,
    ) -> Result<Pipeline, String> {
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            secure,
            slot: Slot {
                frames: Mutex::new(VecDeque::new()),
                ready: Condvar::new(),
            },
            counters,
            video,
            codec: config.codec,
            done: (Mutex::new(0), Condvar::new()),
            assembly: Mutex::new(Vec::new()),
        });
        *slot.inner.lock().unwrap() = Some(shared.clone());
        let capturer = Arc::new(Mutex::new(capturer));
        if config.layers.len() > 1 {
            let mut encoders = Vec::new();
            for (i, layer) in config.layers.iter().enumerate() {
                encoders.push(new_layer_encoder(&shared, i, layer, &config)?);
            }
            let s2 = shared.clone();
            let c2 = capturer.clone();
            let (layers, fps) = (config.layers.clone(), config.fps);
            let encode_thread = std::thread::Builder::new()
                .name("flux-stream-encode".into())
                .spawn(move || encode_layers_loop(s2, c2, layers, encoders, fps))
                .map_err(|e| e.to_string())?;
            return Ok(Pipeline {
                shared,
                capturer,
                encode_thread: Some(encode_thread),
            });
        }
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
    c.encoder_bps.store(ladder.bps(), Ordering::Relaxed);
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

fn new_layer_encoder(
    shared: &Arc<Shared>,
    index: usize,
    layer: &LayerConfig,
    config: &PipelineConfig,
) -> Result<Box<dyn Encoder>, String> {
    let c = &shared.counters;
    c.layer_target_bps[index].store(layer.max_bps, Ordering::Relaxed);
    if index + 1 == config.layers.len() {
        c.width.store(layer.width, Ordering::Relaxed);
        c.height.store(layer.height, Ordering::Relaxed);
        c.fps.store(config.fps, Ordering::Relaxed);
        c.encoder_bps.store(layer.max_bps, Ordering::Relaxed);
    }
    let encoder_config = EncoderConfig {
        codec: shared.codec,
        width: layer.width,
        height: layer.height,
        fps: config.fps,
        bitrate_bps: layer.max_bps,
        mode: config.mode,
        keyframe_interval: KEYFRAME_INTERVAL,
    };
    let s2 = shared.clone();
    flux_stream::platform::create_encoder(
        &encoder_config,
        Box::new(move |f| on_layer_encoded(&s2, index, f)),
    )
    .map_err(|e| e.to_string())
}

/// A layer's encoder callback: count it and keep it for the encode thread, which sends the
/// capture's layers together once all are out.
fn on_layer_encoded(shared: &Shared, index: usize, f: EncodedFrame) {
    let c = &shared.counters;
    c.encoded.fetch_add(1, Ordering::Relaxed);
    c.bytes.fetch_add(f.data.len() as u64, Ordering::Relaxed);
    c.layer_bytes[index].fetch_add(f.data.len() as u64, Ordering::Relaxed);
    if f.keyframe {
        c.keyframes.fetch_add(1, Ordering::Relaxed);
        log::info!(
            "stream: layer {index} keyframe {}x{}, {} KB",
            f.width,
            f.height,
            f.data.len() / 1024
        );
    }
    shared.assembly.lock().unwrap().push((index as u8, f));
    let (lock, cv) = &shared.done;
    *lock.lock().unwrap() += 1;
    cv.notify_all();
}

/// Hands the encoded layers of the capture taken at `timestamp_us` to LiveKit as one access
/// unit of layers, as a frame of the stream's full size `size` (whichever layers it holds:
/// WebRTC reconfigures the encoder whenever the frame size changes).
fn send_layers(shared: &Shared, timestamp_us: i64, size: (u32, u32), packed: &mut Vec<u8>) {
    let mut layers: Vec<(u8, EncodedFrame)> = {
        let mut all = shared.assembly.lock().unwrap();
        let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut *all)
            .into_iter()
            .partition(|(_, f)| f.timestamp_us == timestamp_us);
        *all = rest;
        mine
    };
    if layers.is_empty() {
        return;
    }
    if !shared.secure.load(Ordering::Relaxed) {
        return;
    }
    layers.sort_by_key(|(i, _)| *i);
    let parts: Vec<(u8, bool, u32, u32, &[u8])> = layers
        .iter()
        .map(|(i, f)| (*i, f.keyframe, f.width, f.height, f.data.as_slice()))
        .collect();
    webrtc_sys::flux::pack_layers(&parts, packed);
    let (_, top) = layers.last().expect("not empty");
    let c = &shared.counters;
    let ok = shared.video.capture_encoded_frame(&EncodedVideoFrame {
        codec: encoded_codec(top.codec),
        payload: packed.as_slice(),
        timestamp_us: top.timestamp_us,
        frame_type: if top.keyframe {
            EncodedFrameType::Key
        } else {
            EncodedFrameType::Delta
        },
        resolution: VideoResolution {
            width: size.0,
            height: size.1,
        },
        frame_metadata: None,
    });
    if ok {
        c.sent.fetch_add(1, Ordering::Relaxed);
    } else {
        c.dropped_send.fetch_add(1, Ordering::Relaxed);
    }
}

/// The simulcast encode thread: every capture to each active layer's encoder, up to
/// MAX_IN_FLIGHT captures at once, each sent once all its layers are out.
fn encode_layers_loop(
    shared: Arc<Shared>,
    capturer: Arc<Mutex<Box<dyn Capturer>>>,
    layers: Vec<LayerConfig>,
    mut encoders: Vec<Box<dyn Encoder>>,
    fps: u32,
) {
    let period = Duration::from_secs_f64(1.0 / fps.max(1) as f64);
    let rt = crate::rt::promote_current_thread(crate::rt::RtParams {
        period,
        computation: Duration::from_millis(2),
        constraint: period,
    });
    log::info!("stream encode thread ({} layers): {rt}", layers.len());
    let c = shared.counters.clone();
    let n = layers.len();
    let full_size = (layers[n - 1].width, layers[n - 1].height);
    let mut must_key = vec![true; n];
    let mut want_key = vec![false; n];
    let mut last_key_at: Vec<Option<Instant>> = vec![None; n];
    let mut key_asked_at: Option<Instant> = None;
    let mut active = vec![true; n];
    // Requests left over from an earlier stream in this process are not ours.
    let mut rates_seen = webrtc_sys::flux::simulcast_rates().generation;
    webrtc_sys::flux::take_simulcast_keyframes();
    webrtc_sys::flux::take_urgent_keyframes();
    let mut done_seen = 0u64;
    let mut last_stats = Instant::now();
    let mut packed = Vec::new();
    let mut gate = StartGate::new();
    // Captures in the encoders, oldest first: their timestamp and, per layer, the encoder's
    // count of frames in once it was handed in (None: not encoded).
    let mut pending: VecDeque<(i64, Vec<Option<u64>>)> = VecDeque::new();
    loop {
        if shared.stop.load(Ordering::Relaxed) {
            break;
        }
        // 1. Captures whose layers are all out (or dropped) go out, in order.
        while let Some((ts, marks)) = pending.front() {
            let complete = marks.iter().enumerate().all(|(i, m)| {
                m.is_none_or(|n| {
                    let st = encoders[i].stats();
                    st.frames_out + st.frames_dropped >= n
                })
            });
            if !complete {
                break;
            }
            let ts = *ts;
            pending.pop_front();
            send_layers(&shared, ts, full_size, &mut packed);
        }
        if pending.len() as u64 >= MAX_IN_FLIGHT {
            let (lock, cv) = &shared.done;
            let mut d = lock.lock().unwrap();
            if *d == done_seen {
                d = cv.wait_timeout(d, Duration::from_millis(2)).unwrap().0;
            }
            done_seen = *d;
            continue;
        }

        // 2. The network's allocation per layer, and keyframes viewers ask for.
        let now = Instant::now();
        gate.poll();
        if let Some(rc) = shared.video.take_rate_control_request() {
            let bps = rc.target_bitrate_bps;
            if c.first_target_bps.load(Ordering::Relaxed) == 0 && bps > 0 {
                webrtc_sys::flux::set_video_start_bitrate(0);
                c.first_target_bps.store(bps, Ordering::Relaxed);
                log::info!("stream: first network target {} kbps", bps / 1000);
            }
            c.target_bps.store(bps, Ordering::Relaxed);
        }
        let rates = webrtc_sys::flux::simulcast_rates();
        if rates.generation != rates_seen && rates.count as usize >= n {
            rates_seen = rates.generation;
            for i in 0..n {
                let bps = (rates.bps[i] as u64).min(layers[i].max_bps);
                let on = bps > 0;
                if on && !active[i] {
                    // Back from a pause: its viewers need a keyframe to start from.
                    must_key[i] = true;
                }
                if on != active[i] {
                    log::info!(
                        "stream: layer {i} ({}x{}) {}",
                        layers[i].width,
                        layers[i].height,
                        if on { "resumed" } else { "paused" }
                    );
                }
                active[i] = on;
                c.layer_target_bps[i].store(bps, Ordering::Relaxed);
                if on {
                    if let Err(e) = encoders[i].set_rate(bps, fps) {
                        log::warn!("stream: layer {i} rate change failed: {e}");
                    }
                }
            }
            if let Some(top) = c.layer_target_bps.get(n - 1) {
                c.encoder_bps
                    .store(top.load(Ordering::Relaxed), Ordering::Relaxed);
            }
        }
        if shared.video.take_keyframe_request() {
            log::info!("stream: keyframe requested (all layers)");
            c.keyframe_requests.fetch_add(1, Ordering::Relaxed);
            want_key.iter_mut().for_each(|w| *w = true);
            key_asked_at = Some(now);
        }
        let urgent = webrtc_sys::flux::take_urgent_keyframes();
        if urgent != 0 {
            for (i, m) in must_key.iter_mut().enumerate() {
                if urgent & 1 != 0 || urgent & (2 << i) != 0 {
                    *m = true;
                }
            }
            key_asked_at = Some(now);
        }
        let asked = webrtc_sys::flux::take_simulcast_keyframes();
        if asked != 0 {
            log::info!("stream: keyframe requested (layers {asked:#b})");
            c.keyframe_requests.fetch_add(1, Ordering::Relaxed);
            for (i, w) in want_key.iter_mut().enumerate() {
                if asked & (1 << i) != 0 {
                    *w = true;
                }
            }
            key_asked_at = Some(now);
        }
        if last_stats.elapsed() >= Duration::from_secs(1) {
            last_stats = Instant::now();
            let mut dropped = 0;
            for (i, e) in encoders.iter().enumerate() {
                let st = e.stats();
                c.layer_encode_us[i].store(st.encode_us_mean, Ordering::Relaxed);
                c.layer_dropped[i].store(st.frames_dropped, Ordering::Relaxed);
                dropped += st.frames_dropped;
            }
            let top = encoders[n - 1].stats();
            c.encode_us_mean
                .store(top.encode_us_mean, Ordering::Relaxed);
            c.encode_us_max.store(top.encode_us_max, Ordering::Relaxed);
            c.encoder_dropped_session.store(dropped, Ordering::Relaxed);
        }

        // 3. The newest frame.
        let frame = {
            let mut q = shared.slot.frames.lock().unwrap();
            if q.is_empty() {
                q = shared
                    .slot
                    .ready
                    .wait_timeout(q, Duration::from_millis(10))
                    .unwrap()
                    .0;
            }
            let newest = q.pop_back();
            for old in q.drain(..) {
                if !old.repeated {
                    c.dropped_queue.fetch_add(1, Ordering::Relaxed);
                }
            }
            newest
        };
        let pending_key = (0..n).any(|i| active[i] && (must_key[i] || want_key[i]));
        let Some(frame) = frame else {
            if pending_key && key_asked_at.is_some_and(|t| t.elapsed() > Duration::from_millis(30))
            {
                capturer.lock().unwrap().request_repeat();
                key_asked_at = Some(Instant::now());
            }
            continue;
        };
        if !shared.secure.load(Ordering::Relaxed) {
            c.skipped_insecure.fetch_add(1, Ordering::Relaxed);
            must_key.iter_mut().for_each(|m| *m = true);
            continue;
        }
        if !gate.ready(&shared, full_size, frame.timestamp_us) {
            // A still screen sends no frames: have the last one again for the first keyframe.
            key_asked_at = key_asked_at.or(Some(now));
            continue;
        }

        // 4. Encode each layer someone takes.
        done_seen = *shared.done.0.lock().unwrap();
        let mut submitted = false;
        let mut marks = vec![None; n];
        for i in 0..n {
            if !active[i] {
                continue;
            }
            let key = must_key[i]
                || (want_key[i]
                    && last_key_at[i].is_none_or(|t| now.duration_since(t) >= KEY_SPACING));
            match encoders[i].encode(&frame, key) {
                Ok(()) => {
                    submitted = true;
                    marks[i] = Some(encoders[i].stats().frames_in);
                    if key {
                        must_key[i] = false;
                        want_key[i] = false;
                        last_key_at[i] = Some(now);
                    }
                }
                Err(e) => {
                    c.encoder_errors.fetch_add(1, Ordering::Relaxed);
                    log::warn!("stream: layer {i} encode failed: {e}");
                }
            }
        }
        if submitted {
            c.submitted.fetch_add(1, Ordering::Relaxed);
            key_asked_at = None;
            pending.push_back((frame.timestamp_us, marks));
        }
    }
    drop(capturer);
    let mut dropped = 0;
    for e in encoders.drain(..) {
        dropped += e.stats().frames_dropped;
    }
    c.encoder_dropped.fetch_add(dropped, Ordering::Relaxed);
    c.encoder_dropped_session.store(0, Ordering::Relaxed);
}

/// The encoder's callback thread: hand the access unit to LiveKit.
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
    webrtc_sys::flux::take_urgent_keyframes();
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
        if let Some(rc) = shared.video.take_rate_control_request() {
            let bps = rc.target_bitrate_bps;
            if c.first_target_bps.load(Ordering::Relaxed) == 0 && bps > 0 {
                // The stream's start bitrate (set around its publication) has done its job.
                webrtc_sys::flux::set_video_start_bitrate(0);
                c.first_target_bps.store(bps, Ordering::Relaxed);
                log::info!("stream: first network target {} kbps", bps / 1000);
            }
            log::debug!(
                target: "flux_voice::stream::rate",
                "target {} kbps at {} fps",
                bps / 1000,
                rc.framerate_fps
            );
            c.target_bps.store(bps, Ordering::Relaxed);
            if bps > 0 {
                change = ladder.on_target(bps, now);
            }
        }
        if shared.video.take_keyframe_request() {
            log::info!("stream: keyframe requested");
            c.keyframe_requests.fetch_add(1, Ordering::Relaxed);
            want_key = true;
            key_asked_at = Some(now);
        }
        // The pass-through lost its reference chain (its first frames, or a frame WebRTC
        // dropped): nothing is sent until a keyframe, so no spacing.
        if webrtc_sys::flux::take_urgent_keyframes() & 1 != 0 && !must_key {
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
                c.encoder_bps.store(bps, Ordering::Relaxed);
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
                        c.encoder_errors.fetch_add(1, Ordering::Relaxed);
                        break;
                    }
                }
                c.encoder_dropped.fetch_add(dropped, Ordering::Relaxed);
                c.encoder_dropped_session.store(0, Ordering::Relaxed);
                session_dropped = 0;
                session_started = Instant::now();
                c.resolution_changes.fetch_add(1, Ordering::Relaxed);
                must_key = true;
                key_asked_at = Some(now);
                done_seen = *shared.done.0.lock().unwrap();
            }
        }

        // 3. The newest frame.
        let frame = {
            let mut q = shared.slot.frames.lock().unwrap();
            if q.is_empty() {
                q = shared
                    .slot
                    .ready
                    .wait_timeout(q, Duration::from_millis(10))
                    .unwrap()
                    .0;
            }
            let newest = q.pop_back();
            for old in q.drain(..) {
                if !old.repeated {
                    c.dropped_queue.fetch_add(1, Ordering::Relaxed);
                }
            }
            newest
        };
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
            c.skipped_rate.fetch_add(1, Ordering::Relaxed);
            continue;
        }
        if !shared.secure.load(Ordering::Relaxed) {
            c.skipped_insecure.fetch_add(1, Ordering::Relaxed);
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
                c.submitted.fetch_add(1, Ordering::Relaxed);
                next_due_us =
                    if next_due_us == i64::MIN || next_due_us + interval_us < frame.timestamp_us {
                        frame.timestamp_us + interval_us
                    } else {
                        next_due_us + interval_us
                    };
            }
            Err(e) => {
                c.encoder_errors.fetch_add(1, Ordering::Relaxed);
                log::warn!("stream: encode failed: {e}");
            }
        }
    }
    drop(capturer);
    let dropped = encoder.stats().frames_dropped;
    drop(encoder);
    c.encoder_dropped.fetch_add(dropped, Ordering::Relaxed);
    c.encoder_dropped_session.store(0, Ordering::Relaxed);
}
