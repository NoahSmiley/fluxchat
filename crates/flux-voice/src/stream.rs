//! The native stream: screen share captured and encoded in hardware (`flux-stream`) and
//! published into the call's screen room (docs/STREAMING.md).
//!
//! The publisher joins the screen room (`<channelId>:screen`) as `<userId>-stream`, end to end
//! encrypted with that member's `screen` frame keys (docs/E2EE.md), and publishes:
//!
//! * a ScreenShare video track from LiveKit's pre-encoded source: the hardware encoder's
//!   access units go out as they are, WebRTC only packetizes, paces, estimates bandwidth,
//!   retransmits and encrypts. Its rate and keyframe requests drive the encoder;
//! * a ScreenShareAudio track: the captured app audio as stereo Opus in music mode (no DTX,
//!   no echo cancellation, noise suppression or gain control).
//!
//! The webview stays in the screen room as `<userId>` to watch; it never publishes the screen
//! while this runs.

mod ladder;
mod pipeline;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use flux_stream::{CaptureConfig, Codec, ContentMode, TargetKind};
use livekit::e2ee::EncryptionType;
use livekit::options::{
    AudioEncoding, TrackPublishOptions, VideoCodec, VideoEncoding, VideoPreset,
};
use livekit::prelude::*;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::rtp_parameters::DegradationPreference;
use livekit::webrtc::rtp_sender::VideoEncoderBackend;
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::task::JoinHandle;

pub use ladder::{floor_bps, rungs};
use pipeline::{Counters, LayerConfig, Pipeline, PipelineConfig, SlotHandle, MAX_LAYERS};

use crate::e2ee::{self, EncryptionState, FrameKeys};
use crate::events::{EventSink, VoiceEvent};
use crate::VoiceError;

/// Quality presets (docs/STREAMING.md, "Quality"). The size is a ceiling: the capture keeps
/// its aspect ratio inside it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum StreamPreset {
    /// The display's own size (up to 4K worth of pixels) at its refresh rate (up to 144).
    #[serde(rename = "source")]
    Source,
    #[serde(rename = "1440p120")]
    P1440x120,
    #[serde(rename = "1440p60")]
    P1440x60,
    #[serde(rename = "1080p120")]
    P1080x120,
    #[default]
    #[serde(rename = "1080p60")]
    P1080x60,
    #[serde(rename = "720p60")]
    P720x60,
}

impl StreamPreset {
    /// The bounding box and frame rate (`None`: the source's).
    fn limits(self) -> (Option<(u32, u32)>, Option<u32>) {
        match self {
            StreamPreset::Source => (None, None),
            StreamPreset::P1440x120 => (Some((2560, 1440)), Some(120)),
            StreamPreset::P1440x60 => (Some((2560, 1440)), Some(60)),
            StreamPreset::P1080x120 => (Some((1920, 1080)), Some(120)),
            StreamPreset::P1080x60 => (Some((1920, 1080)), Some(60)),
            StreamPreset::P720x60 => (Some((1280, 720)), Some(60)),
        }
    }

    /// The starting bitrate (and ceiling) for a stream at `w` x `h` and `fps`: the table's
    /// values for the named presets, and for Source the same curve through them (bitrate grows
    /// as the pixel rate to the power 0.75), between 6 and 50 Mbps.
    pub fn bitrate(self, w: u32, h: u32, fps: u32) -> u64 {
        match self {
            StreamPreset::P1440x120 => 30_000_000,
            StreamPreset::P1440x60 => 20_000_000,
            StreamPreset::P1080x120 => 18_000_000,
            StreamPreset::P1080x60 => 12_000_000,
            StreamPreset::P720x60 => 6_000_000,
            StreamPreset::Source => {
                let rate = w as f64 * h as f64 * fps as f64;
                let base = 2560.0 * 1440.0 * 60.0;
                (20e6 * (rate / base).powf(0.75)).clamp(6e6, 50e6) as u64
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StreamMode {
    /// Games, video: hold the frame rate, give up resolution first.
    #[default]
    Motion,
    /// Text, code: hold the resolution, give up frame rate first.
    Detail,
}

impl From<StreamMode> for ContentMode {
    fn from(m: StreamMode) -> Self {
        match m {
            StreamMode::Motion => ContentMode::Motion,
            StreamMode::Detail => ContentMode::Detail,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StreamCodec {
    Av1,
    #[default]
    Hevc,
    H264,
}

impl From<StreamCodec> for Codec {
    fn from(c: StreamCodec) -> Self {
        match c {
            StreamCodec::Av1 => Codec::Av1,
            StreamCodec::Hevc => Codec::Hevc,
            StreamCodec::H264 => Codec::H264,
        }
    }
}

fn codec_name(c: Codec) -> &'static str {
    match c {
        Codec::Av1 => "av1",
        Codec::Hevc => "hevc",
        Codec::H264 => "h264",
    }
}

fn yes() -> bool {
    true
}

/// Starts a stream with a token from `POST /api/voice/token` (`streamToken`, for
/// `<userId>-stream` in the screen room).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamRequest {
    pub url: String,
    pub token: String,
    /// From [`StreamClient::targets`], or `synthetic:<w>x<h>@<fps>` (the stamped test source).
    pub target_id: String,
    #[serde(default)]
    pub preset: StreamPreset,
    #[serde(default)]
    pub mode: StreamMode,
    /// The best codec every viewer decodes (docs/STREAMING.md, "Codec choice"). Falls back
    /// AV1 -> HEVC -> H.264 when this Mac can't encode it or the server won't take it.
    #[serde(default)]
    pub codec: StreamCodec,
    /// Capture the target's audio (never Flux's own).
    #[serde(default = "yes")]
    pub audio: bool,
    #[serde(default = "yes")]
    pub cursor: bool,
    /// Overrides the preset's bitrate (kbps), for measurements.
    #[serde(default)]
    pub bitrate_kbps: Option<u64>,
    /// Quality levels (simulcast): 1 (or 0) streams one; 2 or 3 also stream smaller copies
    /// (about 1080p and 720p under a larger stream), so the server can give each viewer the
    /// one their connection takes while the others keep the full picture.
    #[serde(default)]
    pub layers: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamInfo {
    pub identity: String,
    /// The codec published (after any fallback).
    pub codec: &'static str,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u64,
    pub audio: bool,
    /// Quality levels streamed (1 without simulcast).
    pub layers: u32,
}

/// One simulcast layer's state, in [`StreamStats::layers`].
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerStats {
    pub width: u32,
    pub height: u32,
    /// The network's share for it (0: paused, nobody takes it or it does not fit).
    pub target_kbps: f32,
    /// Encoded over the last second.
    pub bitrate_kbps: f32,
    pub encode_ms: f32,
    pub dropped_encoder: u64,
}

/// Something that can be streamed, for the picker.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamTarget {
    pub id: String,
    /// `display`, `window` or `application`.
    pub kind: &'static str,
    pub name: String,
    pub app_name: Option<String>,
    pub width: u32,
    pub height: u32,
    pub refresh_hz: u32,
}

/// A hardware encoder this machine has.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamCaps {
    pub codec: &'static str,
    pub max_width: u32,
    pub max_height: u32,
    pub max_fps: u32,
    pub name: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StreamState {
    Starting,
    Live,
    Reconnecting,
    #[default]
    Stopped,
}

/// The stream's pipeline, once a second: what each stage did, and where frames were lost.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStats {
    pub state: StreamState,
    pub codec: String,
    /// What the server negotiated for the video track (`video/H265`, `video/H264`).
    pub negotiated_codec: String,
    pub mode: String,
    pub capture_width: u32,
    pub capture_height: u32,
    /// What the encoder runs at now (the ladder's rung and frame rate).
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// Over the last second: new frames captured, zero-hertz repeats, access units out.
    pub capture_fps: f32,
    pub repeat_fps: f32,
    pub encoded_fps: f32,
    /// Time in the hardware encoder per frame, mean and worst over the last second.
    pub encode_ms: f32,
    pub encode_max_ms: f32,
    /// Encoded bitrate over the last second; the network's target (and its first value);
    /// the preset's ceiling; what the encoder was told.
    pub bitrate_kbps: f32,
    pub target_kbps: f32,
    pub first_target_kbps: f32,
    pub preset_kbps: f32,
    pub encoder_kbps: f32,
    pub frames_captured: u64,
    pub frames_repeated: u64,
    pub frames_encoded: u64,
    pub frames_sent: u64,
    /// Lost to capture outrunning the encoder (the newest frame was taken instead).
    pub dropped_queue: u64,
    /// Dropped by the hardware encoder.
    pub dropped_encoder: u64,
    /// Refused by LiveKit's encoded source.
    pub dropped_send: u64,
    /// Handed to WebRTC but not sent (dropped before its pass-through encoder).
    pub dropped_webrtc: u64,
    /// Skipped on purpose: Detail mode's lower frame rate; not yet encrypted.
    pub skipped_rate: u64,
    pub skipped_insecure: u64,
    pub keyframes: u64,
    pub keyframe_requests: u64,
    pub resolution_changes: u64,
    pub encoder_errors: u64,
    pub audio_frames_sent: u64,
    /// libwebrtc's view of the video stream.
    pub rtp_frames_encoded: u64,
    pub rtp_frames_sent: u64,
    pub rtp_key_frames: u64,
    pub packets_sent: u64,
    pub retransmitted_packets: u64,
    pub nack_count: u64,
    pub pli_count: u64,
    pub fir_count: u64,
    /// Mean time packets waited in the pacer.
    pub packet_send_delay_ms: f32,
    pub rtt_ms: f32,
    pub fraction_lost: f32,
    pub available_outgoing_kbps: f32,
    pub quality_limitation: String,
    /// Simulcast layers, smallest first (empty for one layer).
    pub layers: Vec<LayerStats>,
}

struct Session {
    room: Room,
    identity: String,
    request: StreamRequest,
    synthetic: Option<(u32, u32, u32)>,
    capture_size: (u32, u32),
    fps: u32,
    preset_bps: u64,
    /// Simulcast layers of the current codec (empty: one layer).
    layers: Mutex<Vec<LayerConfig>>,
    caps: Vec<StreamCaps>,
    codec: Mutex<Codec>,
    video: Mutex<Option<(LocalVideoTrack, NativeVideoSource)>>,
    audio: Option<(NativeAudioSource, LocalAudioTrack)>,
    pipeline: Mutex<Option<Pipeline>>,
    counters: Arc<Counters>,
    secure: Arc<AtomicBool>,
    state: Mutex<StreamState>,
    closing: AtomicBool,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    encryption: Mutex<HashMap<String, EncryptionState>>,
    negotiated: Mutex<String>,
}

impl Session {
    fn video_track(&self) -> Option<LocalVideoTrack> {
        self.video.lock().as_ref().map(|(t, _)| t.clone())
    }
}

struct Inner {
    events: EventSink,
    /// Measurements only (`harness` feature): publish without end-to-end encryption.
    unencrypted: AtomicBool,
    keys: Mutex<FrameKeys>,
    session: Mutex<Option<Arc<Session>>>,
    op: tokio::sync::Mutex<()>,
    rt: tokio::runtime::Handle,
}

/// The native stream publisher. One stream at a time.
pub struct StreamClient {
    inner: Arc<Inner>,
    runtime: Option<tokio::runtime::Runtime>,
}

/// libwebrtc's transport settings for screen share video (docs/STREAMING.md, "Latency").
///
/// libwebrtc paces screen content at 1.0x the bandwidth estimate and lets up to 2.9 s queue
/// in the pacer (its default-on `WebRTC-ProbingScreenshareBwe` settings), so every frame
/// larger than the average waits there: a 1440p keyframe for well over 100 ms. The stream
/// paces at 2.5x (the old video default: a frame leaves in well under a frame interval) and
/// has the pacer catch up once 300 ms are queued, keeping the experiment's probing of an
/// application-limited link. `FLUX_STREAM_PACING` overrides the value, for measurements.
///
/// When more is in flight than the congestion window allows, libwebrtc by default drops
/// frames before the encoder (`DropFrame:true`). Dropping a pre-encoded frame breaks the
/// reference chain: the pass-through then holds every frame until a keyframe, which on a
/// congested link is exactly what it cannot afford, and the next drop starts it over (with
/// an 8 Mbps uplink, ten keyframes in the stream's first second). With `DropFrame:false` the
/// window lowers the encoder's target instead, which the encoder follows within a frame.
/// `FLUX_STREAM_CWND` overrides it, for measurements.
fn apply_transport_trials() {
    let value =
        std::env::var("FLUX_STREAM_PACING").unwrap_or_else(|_| "2.5,300,80,40,-60,3".to_string());
    webrtc_sys::flux::set_field_trial("WebRTC-ProbingScreenshareBwe", &value);
    let cwnd = std::env::var("FLUX_STREAM_CWND")
        .unwrap_or_else(|_| "QueueSize:350,MinBitrate:30000,DropFrame:false".to_string());
    webrtc_sys::flux::set_field_trial("WebRTC-CongestionWindow", &cwnd);
    // An ICE route change (the connection settling on another candidate pair, often a few
    // hundred ms in) resets the estimator to the start bitrate; with this it resets to the
    // lower of the start and its current estimate instead of jumping above a slow link.
    // Measured with an 8 Mbps uplink at 1440p60: without it the reset sent the estimate back to
    // 14 Mbps, the queue overflowed and the target collapsed to 0.3 Mbps for nine seconds
    // (p95 latency 1 s, 159 frames lost); with it, no frame lost and steady p95 25 ms.
    let reset = std::env::var("FLUX_STREAM_ROUTE_RESET").unwrap_or_else(|_| "Enabled".into());
    webrtc_sys::flux::set_field_trial("WebRTC-Bwe-SafeResetOnRouteChange", &reset);
    // The loss-based estimator (v2) blames loss above 5% on the rate: past it, the instant
    // upper bound is 100 kbps over (loss - 0.05) and the loss it accepts as the link's own
    // shrinks towards 5% as the rate grows. Random loss of 5% crosses that whenever a window
    // comes out a little higher, and the estimate fell: 34.8 to 5.2 Mbps at 3456x2234@60 and
    // 33.6 to 15.8 at 1440p120 (harness, 5% random uplink loss). With both offsets at 10% the
    // same runs hold the full rate throughout, while a real bottleneck still sets it (the delay
    // signal, and loss over 10%): an 8 Mbps uplink holds 8.1 to 8.9 Mbps either way.
    // `FLUX_STREAM_LOSS_BWE` overrides it, for measurements.
    let loss = std::env::var("FLUX_STREAM_LOSS_BWE").unwrap_or_else(|_| {
        "Enabled:true,InherentLossUpperBoundOffset:0.1,InstantUpperBoundLossOffset:0.1".into()
    });
    webrtc_sys::flux::set_field_trial("WebRTC-Bwe-LossBasedBweV2", &loss);
}

impl StreamClient {
    pub fn new(events: EventSink) -> Result<StreamClient, VoiceError> {
        apply_transport_trials();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("flux-stream-rt")
            .enable_all()
            .build()
            .map_err(|e| VoiceError::Audio(format!("cannot start the stream runtime: {e}")))?;
        let inner = Arc::new(Inner {
            events,
            unencrypted: AtomicBool::new(false),
            keys: Mutex::new(FrameKeys::default()),
            session: Mutex::new(None),
            op: tokio::sync::Mutex::new(()),
            rt: runtime.handle().clone(),
        });
        Ok(StreamClient {
            inner,
            runtime: Some(runtime),
        })
    }

    async fn run<T: Send + 'static>(
        &self,
        f: impl std::future::Future<Output = T> + Send + 'static,
    ) -> T {
        self.inner.rt.spawn(f).await.expect("stream task panicked")
    }

    /// Displays, windows and applications to stream.
    pub async fn targets(&self) -> Result<Vec<StreamTarget>, VoiceError> {
        let list = self
            .inner
            .rt
            .spawn_blocking(platform_targets)
            .await
            .map_err(|e| VoiceError::Stream(e.to_string()))??;
        Ok(list)
    }

    /// The hardware encoders (measured once per process: about a second the first time).
    pub async fn caps(&self) -> Vec<StreamCaps> {
        self.inner
            .rt
            .spawn_blocking(platform_caps)
            .await
            .unwrap_or_default()
    }

    pub async fn start(&self, req: StreamRequest) -> Result<StreamInfo, VoiceError> {
        let inner = self.inner.clone();
        self.run(async move { inner.start(req).await }).await
    }

    /// Stops the stream and drops its frame keys and send index (keys set from here on are
    /// for the next stream).
    pub async fn stop(&self) {
        self.inner.keys.lock().reset();
        let inner = self.inner.clone();
        self.run(async move { inner.stop(None).await }).await
    }

    /// Publishes the next streams without end-to-end encryption, to measure what encryption
    /// costs. Only in the measurement harness (the `harness` feature).
    #[cfg(feature = "harness")]
    pub fn measure_without_encryption(&self, on: bool) {
        self.inner.unencrypted.store(on, Ordering::Relaxed);
    }

    /// Moves a running stream to `codec` (docs/STREAMING.md, "Codec choice": when a viewer who
    /// can't decode the current codec joins, or the last one who couldn't leaves). The first
    /// frame in the new codec is a keyframe; the capture restarts with it. Returns the codec
    /// now streamed.
    pub async fn set_codec(&self, codec: StreamCodec) -> Result<StreamCodec, VoiceError> {
        let inner = self.inner.clone();
        self.run(async move {
            let _op = inner.op.lock().await;
            let Some(s) = inner.session() else {
                return Err(VoiceError::Stream("not streaming".into()));
            };
            inner.switch_codec(&s, codec.into()).await?;
            let now = *s.codec.lock();
            Ok(match now {
                Codec::Av1 => StreamCodec::Av1,
                Codec::Hevc => StreamCodec::Hevc,
                Codec::H264 => StreamCodec::H264,
            })
        })
        .await
    }

    pub fn is_streaming(&self) -> bool {
        self.inner.session.lock().is_some()
    }

    /// Installs `key` (a member's 32-byte `screen` frame secret, docs/E2EE.md) for participant
    /// `identity` in the screen room (for our own sender, `<userId>-stream`) at ring index
    /// `index` (epoch mod 16). Our own key is sent with once
    /// [`Self::set_stream_send_key_index`] picks its index. Works before a stream starts.
    pub async fn set_stream_key(
        &self,
        identity: String,
        index: u32,
        key: Vec<u8>,
    ) -> Result<(), VoiceError> {
        e2ee::check_key(index, &key)?;
        let inner = self.inner.clone();
        // PBKDF2 (100,000 rounds) runs here: off the media threads.
        self.inner
            .rt
            .spawn_blocking(move || {
                let (provider, generation) = inner.keys.lock().provider();
                e2ee::install(&provider, &identity, index, key.clone());
                inner.keys.lock().record(generation, &identity, index, key);
            })
            .await
            .map_err(|e| VoiceError::Stream(e.to_string()))
    }

    /// The stream's sender switches to the key at `index` (set it on `e2ee_execute`). Until it
    /// is set, nothing the stream sends can be decrypted: LiveKit drops every frame.
    pub fn set_stream_send_key_index(&self, index: u32) -> Result<(), VoiceError> {
        e2ee::check_index(index)?;
        let send = {
            let mut keys = self.inner.keys.lock();
            keys.set_send_index(index);
            keys.send_index()
        };
        if let Some(s) = self.inner.session() {
            apply_send_index(&s.room, send);
        }
        Ok(())
    }

    /// The pipeline and libwebrtc's view of it.
    pub async fn stats(&self) -> StreamStats {
        let inner = self.inner.clone();
        self.run(async move {
            match inner.session() {
                Some(s) => snapshot(&s, None).await,
                None => StreamStats::default(),
            }
        })
        .await
    }

    pub fn shutdown(&mut self) {
        let inner = self.inner.clone();
        if let Some(rt) = self.runtime.take() {
            rt.block_on(async move {
                let i2 = inner.clone();
                inner
                    .rt
                    .spawn(async move { i2.stop(None).await })
                    .await
                    .ok();
            });
            rt.shutdown_timeout(Duration::from_secs(2));
        }
    }
}

impl Drop for StreamClient {
    fn drop(&mut self) {
        if let Some(s) = self.inner.session.lock().take() {
            if let Some(mut p) = s.pipeline.lock().take() {
                p.stop();
            }
        }
        if let Some(rt) = self.runtime.take() {
            rt.shutdown_background();
        }
    }
}

fn platform_targets() -> Result<Vec<StreamTarget>, VoiceError> {
    #[cfg(any(target_os = "macos", windows))]
    {
        let list = flux_stream::platform::list_targets().map_err(stream_error)?;
        Ok(list
            .into_iter()
            .map(|t| StreamTarget {
                id: t.id,
                kind: match t.kind {
                    TargetKind::Display => "display",
                    TargetKind::Window => "window",
                    TargetKind::Application => "application",
                },
                name: t.name,
                app_name: t.app_name,
                width: t.width,
                height: t.height,
                refresh_hz: t.refresh_hz,
            })
            .collect())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    Err(VoiceError::Stream(
        "no screen capture on this platform".into(),
    ))
}

fn platform_caps() -> Vec<StreamCaps> {
    #[cfg(any(target_os = "macos", windows))]
    {
        flux_stream::platform::encoder_caps()
            .into_iter()
            .map(|c| StreamCaps {
                codec: codec_name(c.codec),
                max_width: c.max_width,
                max_height: c.max_height,
                max_fps: c.max_fps,
                name: c.name,
            })
            .collect()
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    Vec::new()
}

fn stream_error(e: flux_stream::StreamError) -> VoiceError {
    VoiceError::Stream(e.to_string())
}

/// The capture size for a preset: inside its box (Source: at most 4K worth of pixels).
fn capture_size(native: (u32, u32), preset: StreamPreset) -> (u32, u32) {
    let (w, h) = (native.0 as f64, native.1 as f64);
    let s = match preset.limits().0 {
        Some((bw, bh)) => (bw as f64 / w).min(bh as f64 / h).min(1.0),
        None => ((3840.0 * 2160.0) / (w * h)).sqrt().min(1.0),
    };
    (
        ((w * s).round() as u32 & !1).max(2),
        ((h * s).round() as u32 & !1).max(2),
    )
}

/// `synthetic:<w>x<h>@<fps>`.
fn parse_synthetic(id: &str) -> Option<(u32, u32, u32)> {
    let rest = id.strip_prefix("synthetic:")?;
    let (size, fps) = rest.split_once('@')?;
    let (w, h) = size.split_once('x')?;
    Some((w.parse().ok()?, h.parse().ok()?, fps.parse().ok()?))
}

fn room_options(keys: &FrameKeys) -> RoomOptions {
    let mut options = RoomOptions::default();
    options.encryption = Some(keys.options());
    // The publisher only sends.
    options.auto_subscribe = false;
    options.adaptive_stream = false;
    options.dynacast = false;
    // One peer connection: the SDK then offers Opus with stereo=1, so the screen audio is
    // encoded in stereo music mode.
    options.single_peer_connection = true;
    options
}

/// The encoder's time per pixel for `codec` from its measured throughput (`encoder_caps`).
fn ns_per_pixel(caps: &[StreamCaps], codec: Codec) -> Option<f64> {
    caps.iter()
        .find(|k| k.codec == codec_name(codec))
        .map(|k| 1e9 / (k.max_fps.max(1) as f64 * k.max_width as f64 * k.max_height as f64))
}

/// The simulcast layers for a stream of `size` at `fps` and `bps` (smallest first, the last
/// the stream itself), or none for `layers` 0 or 1, fitted to the encoder: all layers share
/// one engine, so when they would take more than 90% of a frame interval (`ns_per_pixel`)
/// the largest steps down a rung (H.264 at 3456 x 2234 is the engine's whole capacity alone).
///
/// A top layer that stepped down gets the bitrate of its own size, not the display's: H.264's
/// low-latency rate control spends its whole target, so a 2228 x 1440 top layer at the 34.8
/// Mbps meant for 3456 x 2234 sent about 35 Mbps. A new viewer starts on the top layer until the
/// server has measured each layer (seconds), so a viewer on a 6 Mbps link took six times its
/// link, decoded nothing, and the server's estimate for it never fell far enough to move it
/// down (harness: 1 frame in 20 s, three runs of three). At its own 18 Mbps the server moved
/// that viewer to a lower layer in every run.
fn layer_configs(
    size: (u32, u32),
    fps: u32,
    bps: u64,
    layers: u32,
    ns_per_pixel: Option<f64>,
) -> Vec<LayerConfig> {
    let budget_ns = 0.9 * 1e9 / fps.max(1) as f64;
    let sizes = rungs(size.0, size.1);
    for top in &sizes {
        // A smaller top layer gets its own size's bitrate, not the display's.
        let top_bps = if *top == size {
            bps
        } else {
            bps.min(StreamPreset::Source.bitrate(top.0, top.1, fps))
        };
        let l = layers_under(*top, fps, top_bps, layers);
        let ns: f64 = l
            .iter()
            .map(|c| c.width as f64 * c.height as f64 * ns_per_pixel.unwrap_or(0.0))
            .sum();
        if ns <= budget_ns || l.len() < 2 {
            return l;
        }
    }
    Vec::new()
}

/// Copies at about 1080 and 720 lines under a stream larger than 1080p, 720 and 360 under
/// 1080p, 360 under 720p, with bitrates on the presets' curve at half their weight.
fn layers_under(size: (u32, u32), fps: u32, bps: u64, layers: u32) -> Vec<LayerConfig> {
    let layers = (layers as usize).min(MAX_LAYERS);
    if layers <= 1 {
        return Vec::new();
    }
    let short = size.0.min(size.1);
    let wanted: &[u32] = if short > 1080 {
        &[1080, 720]
    } else if short > 720 {
        &[720, 360]
    } else {
        &[360]
    };
    let sizes = rungs(size.0, size.1);
    let mut out: Vec<LayerConfig> = wanted
        .iter()
        .take(layers - 1)
        .filter_map(|lines| sizes.iter().find(|(w, h)| (*w).min(*h) == *lines))
        .map(|&(width, height)| {
            let rate = width as f64 * height as f64 * fps as f64;
            let at = 20e6 * (rate / (2560.0 * 1440.0 * 60.0)).powf(0.75) * 0.5;
            LayerConfig {
                width,
                height,
                max_bps: (at.max(500e3) as u64).min(bps),
            }
        })
        .collect();
    out.reverse();
    out.push(LayerConfig {
        width: size.0,
        height: size.1,
        max_bps: bps,
    });
    if out.len() < 2 {
        return Vec::new();
    }
    out
}

fn video_options(codec: Codec, bps: u64, fps: u32, layers: &[LayerConfig]) -> TrackPublishOptions {
    let presets: Vec<VideoPreset> = layers
        .iter()
        .take(layers.len().saturating_sub(1))
        .map(|l| VideoPreset {
            width: l.width,
            height: l.height,
            encoding: VideoEncoding {
                max_bitrate: l.max_bps,
                max_framerate: fps as f64,
            },
        })
        .collect();
    TrackPublishOptions {
        source: TrackSource::Screenshare,
        video_codec: match codec {
            Codec::Av1 => VideoCodec::AV1,
            Codec::Hevc => VideoCodec::H265,
            Codec::H264 => VideoCodec::H264,
        },
        video_encoder: VideoEncoderBackend::PreEncoded,
        video_encoding: Some(VideoEncoding {
            // With layers, the largest one's ceiling (under the stream's when it is smaller).
            max_bitrate: layers.last().map_or(bps, |l| l.max_bps),
            max_framerate: fps as f64,
        }),
        // One layer from the hardware encoder (resolution steps happen in the encoder), or
        // the simulcast layers it encodes.
        simulcast: !presets.is_empty(),
        simulcast_layers: (!presets.is_empty()).then_some(presets),
        degradation_preference: Some(DegradationPreference::MaintainResolution),
        dtx: false,
        red: false,
        ..TrackPublishOptions::default()
    }
}

fn audio_options() -> TrackPublishOptions {
    TrackPublishOptions {
        source: TrackSource::ScreenshareAudio,
        audio_encoding: Some(AudioEncoding {
            max_bitrate: 128_000,
        }),
        dtx: false,
        // See client.rs: asking for RED makes the server register the track as RED.
        red: false,
        ..TrackPublishOptions::default()
    }
}

/// Points every local frame cryptor (video and audio) at the send index.
fn apply_send_index(room: &Room, index: i32) {
    let local = room.local_participant().identity();
    for ((identity, _), cryptor) in room.e2ee_manager().frame_cryptors() {
        if identity == local {
            cryptor.set_key_index(index);
        }
    }
}

/// Whether every local publication sends through an enabled frame cryptor (pointed at the
/// send index on the way); `None` with nothing published.
fn local_encrypted(room: &Room, send_index: i32) -> Option<bool> {
    let local = room.local_participant();
    let identity = local.identity();
    let cryptors = room.e2ee_manager().frame_cryptors();
    let mut published = false;
    for (sid, publication) in local.track_publications() {
        published = true;
        match cryptors.get(&(identity.clone(), sid)) {
            Some(c) if publication.encryption_type() != EncryptionType::None && c.enabled() => {
                c.set_key_index(send_index);
            }
            _ => return Some(false),
        }
    }
    published.then_some(true)
}

impl Inner {
    fn emit(&self, e: VoiceEvent) {
        (self.events)(e);
    }

    fn session(&self) -> Option<Arc<Session>> {
        self.session.lock().clone()
    }

    fn set_state(&self, s: &Session, state: StreamState, error: Option<String>) {
        *s.state.lock() = state;
        self.emit(VoiceEvent::StreamState { state, error });
    }

    /// Feeds the encoder's output to LiveKit only while every publication is encrypted.
    fn secure(&self, s: &Session) -> bool {
        if self.unencrypted.load(Ordering::Relaxed) {
            s.secure.store(true, Ordering::Relaxed);
            return true;
        }
        let send_index = self.keys.lock().send_index();
        let ok = local_encrypted(&s.room, send_index) == Some(true);
        s.secure.store(ok, Ordering::Relaxed);
        if !ok {
            log::error!("the stream is not encrypted end to end; not sending it");
            self.set_encryption(s, &s.identity, EncryptionState::Unencrypted);
        }
        ok
    }

    fn set_encryption(&self, s: &Session, identity: &str, state: EncryptionState) {
        {
            let mut states = s.encryption.lock();
            if states.get(identity) == Some(&state) {
                return;
            }
            states.insert(identity.to_string(), state);
        }
        self.emit(VoiceEvent::StreamEncryption {
            identity: identity.to_string(),
            state,
        });
    }

    async fn start(self: &Arc<Self>, req: StreamRequest) -> Result<StreamInfo, VoiceError> {
        let _op = self.op.lock().await;
        let old = self.session.lock().take();
        if let Some(old) = old {
            self.close(&old, None).await;
        }
        self.emit(VoiceEvent::StreamState {
            state: StreamState::Starting,
            error: None,
        });
        match self.start_inner(req).await {
            Ok(info) => Ok(info),
            Err(e) => {
                self.emit(VoiceEvent::StreamState {
                    state: StreamState::Stopped,
                    error: Some(e.to_string()),
                });
                Err(e)
            }
        }
    }

    async fn start_inner(self: &Arc<Self>, req: StreamRequest) -> Result<StreamInfo, VoiceError> {
        let limit_fps = req.preset.limits().1;
        // The target's own size and rate.
        let synthetic = parse_synthetic(&req.target_id);
        let (native, refresh) = match synthetic {
            Some((w, h, fps)) => ((w, h), fps),
            None => {
                let id = req.target_id.clone();
                let t = tokio::task::spawn_blocking(move || {
                    platform_targets().map(|l| l.into_iter().find(|t| t.id == id))
                })
                .await
                .map_err(|e| VoiceError::Stream(e.to_string()))??
                .ok_or_else(|| VoiceError::Stream(format!("{} is gone", req.target_id)))?;
                ((t.width, t.height), t.refresh_hz)
            }
        };
        let size = if synthetic.is_some() {
            native
        } else {
            capture_size(native, req.preset)
        };
        let fps = limit_fps.map_or(refresh, |f| f.min(refresh)).clamp(1, 144);
        let bps = req
            .bitrate_kbps
            .map(|k| k * 1000)
            .unwrap_or_else(|| req.preset.bitrate(size.0, size.1, fps));

        // Codecs to try, best first: the one asked for, then what this Mac encodes below it.
        let caps = tokio::task::spawn_blocking(platform_caps)
            .await
            .unwrap_or_default();
        let wanted: Codec = req.codec.into();
        let mut codecs: Vec<Codec> = [Codec::Av1, Codec::Hevc, Codec::H264]
            .into_iter()
            .filter(|c| *c <= wanted && caps.iter().any(|k| k.codec == codec_name(*c)))
            .collect();
        if codecs.is_empty() {
            return Err(VoiceError::Stream(
                "this computer has no hardware video encoder".into(),
            ));
        }

        let layers = layer_configs(size, fps, bps, req.layers, ns_per_pixel(&caps, wanted));
        let mut options = room_options(&self.keys.lock());
        if self.unencrypted.load(Ordering::Relaxed) {
            options.encryption = None;
        }
        // With simulcast, the server pauses layers no viewer takes: none of their frames are
        // encoded then.
        options.dynacast = !layers.is_empty();
        let (room, events) = Room::connect(&req.url, &req.token, options)
            .await
            .map_err(|e| VoiceError::LiveKit(e.to_string()))?;
        let local = room.local_participant();
        let identity = local.identity().0;

        // Video: the first codec the server takes.
        let mut published = None;
        let mut last_error = String::new();
        while !codecs.is_empty() {
            let codec = codecs.remove(0);
            let layers = layer_configs(size, fps, bps, req.layers, ns_per_pixel(&caps, codec));
            match publish_video(&local, codec, size, bps, fps, &layers).await {
                Ok(v) => {
                    published = Some((codec, v, layers));
                    break;
                }
                Err(e) => {
                    log::warn!("stream: the server did not take {}: {e}", codec_name(codec));
                    last_error = e;
                }
            }
        }
        let Some((codec, (video_track, video, mime), layers)) = published else {
            let _ = room.close().await;
            return Err(VoiceError::LiveKit(format!(
                "no codec was accepted for the stream: {last_error}"
            )));
        };
        if codec != wanted {
            self.emit(VoiceEvent::StreamState {
                state: StreamState::Starting,
                error: Some(format!(
                    "Streaming in {} ({} was not available)",
                    codec_name(codec),
                    codec_name(wanted)
                )),
            });
        }

        // Audio: the captured app audio, stereo music.
        let audio = if req.audio {
            let source = NativeAudioSource::new(
                AudioSourceOptions {
                    echo_cancellation: false,
                    noise_suppression: false,
                    auto_gain_control: false,
                },
                48_000,
                2,
                0,
            );
            let track = LocalAudioTrack::create_audio_track(
                "screen-audio",
                RtcAudioSource::Native(source.clone()),
            );
            match local
                .publish_track(LocalTrack::Audio(track.clone()), audio_options())
                .await
            {
                Ok(_) => Some((source, track)),
                Err(e) => {
                    log::warn!("stream: screen audio not published: {e}");
                    None
                }
            }
        } else {
            None
        };

        let session = Arc::new(Session {
            room,
            identity: identity.clone(),
            request: req.clone(),
            synthetic,
            capture_size: size,
            fps,
            preset_bps: bps,
            layers: Mutex::new(layers),
            caps,
            codec: Mutex::new(codec),
            video: Mutex::new(Some((video_track, video))),
            audio,
            pipeline: Mutex::new(None),
            counters: Arc::new(Counters::default()),
            secure: Arc::new(AtomicBool::new(false)),
            state: Mutex::new(StreamState::Starting),
            closing: AtomicBool::new(false),
            tasks: Mutex::new(Vec::new()),
            encryption: Mutex::new(HashMap::new()),
            negotiated: Mutex::new(mime),
        });
        if !self.secure(&session) {
            let _ = session.room.close().await;
            return Err(VoiceError::E2ee(
                "the server did not take an encrypted stream".into(),
            ));
        }
        let (width, height) = match self.start_media(&session).await {
            Ok(size) => size,
            Err(e) => {
                let _ = session.room.close().await;
                return Err(e);
            }
        };
        *self.session.lock() = Some(session.clone());
        apply_send_index(&session.room, self.keys.lock().send_index());

        let events_task = self
            .rt
            .spawn(run_events(Arc::downgrade(self), session.clone(), events));
        let stats_task = self
            .rt
            .spawn(run_stats(Arc::downgrade(self), session.clone()));
        let codec_task = self
            .rt
            .spawn(check_codec(Arc::downgrade(self), session.clone()));
        session
            .tasks
            .lock()
            .extend([events_task, stats_task, codec_task]);
        self.set_state(&session, StreamState::Live, None);
        log::info!(
            "stream: {} {}x{} (capture {}x{}) at {fps} fps, {} kbps, {:?}",
            codec_name(codec),
            width,
            height,
            size.0,
            size.1,
            bps / 1000,
            req.mode
        );
        let layers = session.layers.lock().len().max(1) as u32;
        Ok(StreamInfo {
            identity,
            codec: codec_name(codec),
            width,
            height,
            fps,
            bitrate_kbps: bps / 1000,
            audio: session.audio.is_some(),
            layers,
        })
    }

    /// Starts capture and the encode pipeline for the session's current video publication.
    /// Returns the size the encoder starts at.
    async fn start_media(self: &Arc<Self>, s: &Arc<Session>) -> Result<(u32, u32), VoiceError> {
        let codec = *s.codec.lock();
        let video = s
            .video
            .lock()
            .as_ref()
            .map(|(_, v)| v.clone())
            .ok_or_else(|| VoiceError::Stream("no video publication".into()))?;
        let (size, fps, req) = (s.capture_size, s.fps, s.request.clone());
        let layers = s.layers.lock().clone();
        let top = layers.last().map(|l| (l.width, l.height));
        let slot = SlotHandle::new();
        let audio_sink = s.audio.as_ref().map(|(source, _)| {
            pipeline::audio_sink(source.clone(), s.secure.clone(), s.counters.clone())
        });
        let frames = pipeline::frame_sink(&slot);
        let synthetic = s.synthetic;
        let capturer = tokio::task::spawn_blocking(move || match synthetic {
            #[cfg(target_os = "macos")]
            Some((w, h, f)) => flux_stream::synthetic::start(w, h, f, frames, audio_sink),
            #[cfg(not(target_os = "macos"))]
            Some(_) => Err(flux_stream::StreamError::Platform(
                "the synthetic source runs on macOS".into(),
            )),
            None => start_platform_capture(
                &CaptureConfig {
                    target_id: req.target_id,
                    max_size: Some(size),
                    fps: Some(fps),
                    cursor: req.cursor,
                    audio: req.audio,
                },
                frames,
                audio_sink,
            ),
        })
        .await
        .map_err(|e| VoiceError::Stream(e.to_string()))?
        .map_err(stream_error)?;
        let sizes = rungs(size.0, size.1);
        let start_rung = s
            .caps
            .iter()
            .find(|k| k.codec == codec_name(codec))
            .map(|k| {
                let ns = 1e9 / (k.max_fps.max(1) as f64 * k.max_width as f64 * k.max_height as f64);
                ladder::start_rung(&sizes, fps, ns)
            })
            .unwrap_or(0);
        let pipeline = Pipeline::start(
            PipelineConfig {
                codec,
                mode: s.request.mode.into(),
                size,
                fps,
                cap_bps: s.preset_bps,
                start_rung: if layers.is_empty() { start_rung } else { 0 },
                layers,
            },
            video,
            capturer,
            &slot,
            s.secure.clone(),
            s.counters.clone(),
        )
        .map_err(VoiceError::Stream)?;
        *s.pipeline.lock() = Some(pipeline);
        Ok(top.unwrap_or(sizes[start_rung.min(sizes.len() - 1)]))
    }

    /// Moves the stream to another codec: a new video publication and encoder session (the
    /// first frame in the new codec is a keyframe). The capture restarts with it.
    async fn switch_codec(
        self: &Arc<Self>,
        s: &Arc<Session>,
        codec: Codec,
    ) -> Result<(), VoiceError> {
        if *s.codec.lock() == codec || s.closing.load(Ordering::Relaxed) {
            return Ok(());
        }
        if !s.caps.iter().any(|k| k.codec == codec_name(codec)) {
            return Err(VoiceError::Stream(format!(
                "this computer cannot encode {} in hardware",
                codec_name(codec)
            )));
        }
        log::info!("stream: switching to {}", codec_name(codec));
        self.set_state(s, StreamState::Starting, None);
        let pipeline = s.pipeline.lock().take();
        if let Some(mut p) = pipeline {
            let _ = tokio::task::spawn_blocking(move || p.stop()).await;
        }
        let local = s.room.local_participant();
        let old = s.video.lock().take();
        if let Some((track, _)) = old {
            let sid = local
                .track_publications()
                .into_iter()
                .find(|(_, p)| p.track().is_some_and(|t| t.sid() == track.sid()))
                .map(|(sid, _)| sid);
            if let Some(sid) = sid {
                let _ = local.unpublish_track(&sid).await;
            }
        }
        let layers = layer_configs(
            s.capture_size,
            s.fps,
            s.preset_bps,
            s.request.layers,
            ns_per_pixel(&s.caps, codec),
        );
        let (track, video, mime) =
            publish_video(&local, codec, s.capture_size, s.preset_bps, s.fps, &layers)
                .await
                .map_err(VoiceError::LiveKit)?;
        *s.layers.lock() = layers;
        *s.codec.lock() = codec;
        *s.video.lock() = Some((track, video));
        *s.negotiated.lock() = mime;
        self.secure(s);
        self.start_media(s).await?;
        apply_send_index(&s.room, self.keys.lock().send_index());
        self.set_state(s, StreamState::Live, None);
        Ok(())
    }

    async fn stop(self: &Arc<Self>, error: Option<String>) {
        let _op = self.op.lock().await;
        let current = self.session.lock().take();
        if let Some(s) = current {
            self.close(&s, error).await;
        }
    }

    async fn close(&self, s: &Arc<Session>, error: Option<String>) {
        s.closing.store(true, Ordering::Relaxed);
        s.secure.store(false, Ordering::Relaxed);
        let pipeline = s.pipeline.lock().take();
        if let Some(mut p) = pipeline {
            // Joins the capture and encode threads.
            let _ = tokio::task::spawn_blocking(move || p.stop()).await;
        }
        let _ = s.room.close().await;
        for t in s.tasks.lock().drain(..) {
            t.abort();
        }
        webrtc_sys::flux::set_video_max_bitrate(0);
        webrtc_sys::flux::set_video_start_bitrate(0);
        self.set_state(s, StreamState::Stopped, error);
    }
}

/// Publishes the stream's video track in `codec` from a fresh pre-encoded source. The
/// estimator starts near the stream's bitrate rather than at 300 kbps (the server's answer does
/// not carry the SDK's start bitrate for every codec); the start is set for this publication
/// only: the encode thread clears it once WebRTC's first target arrives.
async fn publish_video(
    local: &LocalParticipant,
    codec: Codec,
    size: (u32, u32),
    bps: u64,
    fps: u32,
    layers: &[LayerConfig],
) -> Result<(LocalVideoTrack, NativeVideoSource, String), String> {
    // With simulcast, the largest layer is the stream (it may be under the capture size).
    let size = layers.last().map_or(size, |l| (l.width, l.height));
    let video = NativeVideoSource::new_encoded(VideoResolution {
        width: size.0,
        height: size.1,
    });
    let track =
        LocalVideoTrack::create_video_track("screen", RtcVideoSource::Native(video.clone()));
    // A third of the stream's bitrate: libwebrtc's first probes (at three and six times the
    // start, up to the max bitrate) find what the link carries within about 100 ms, so a fast
    // link is at the full rate almost at once, while on a slow one the first keyframes are a
    // third the size (an 8 Mbps uplink at 1440p: p95 latency 68 against 132 ms in the first
    // seconds). `FLUX_STREAM_START` overrides the share, for measurements.
    let start = std::env::var("FLUX_STREAM_START")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.3);
    // With simulcast the estimator starts where all layers fit.
    let total: u64 = if layers.is_empty() {
        bps
    } else {
        layers.iter().map(|l| l.max_bps).sum()
    };
    webrtc_sys::flux::set_video_start_bitrate((total as f64 * start / 1000.0) as u32);
    webrtc_sys::flux::set_video_max_bitrate(max_bitrate_kbps(total));
    match local
        .publish_track(
            LocalTrack::Video(track.clone()),
            video_options(codec, bps, fps, layers),
        )
        .await
    {
        Ok(p) => {
            let mime = p.mime_type();
            log::info!("stream: published {} ({mime:?})", codec_name(codec));
            Ok((track, video, mime))
        }
        Err(e) => {
            webrtc_sys::flux::set_video_start_bitrate(0);
            Err(e.to_string())
        }
    }
}

/// The transport's ceiling for a stream whose video needs at most `video_bps`: room for the
/// audio, packet overhead and retransmissions above it. libwebrtc probes up to it (without one,
/// only to 5 Mbps, and a probe's result replaces the estimate). `FLUX_STREAM_MAX_BITRATE`
/// scales it for measurements (0: none).
fn max_bitrate_kbps(video_bps: u64) -> u32 {
    let scale = std::env::var("FLUX_STREAM_MAX_BITRATE")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(1.3);
    if scale <= 0.0 {
        return 0;
    }
    ((video_bps as f64 * scale + 500_000.0) / 1000.0) as u32
}

fn codec_from_mime(mime: &str) -> Option<Codec> {
    match mime.to_ascii_lowercase().as_str() {
        "video/h264" => Some(Codec::H264),
        "video/h265" | "video/hevc" => Some(Codec::Hevc),
        "video/av1" => Some(Codec::Av1),
        _ => None,
    }
}

/// A server that doesn't take the codec asked for may still accept the publication and
/// negotiate another (one without HEVC answers H.264): the pass-through then drops every frame.
/// The negotiated codec shows in the sender's stats within moments; on a mismatch the stream
/// moves to the codec the server chose (or H.264).
async fn check_codec(inner: std::sync::Weak<Inner>, s: Arc<Session>) {
    use livekit::webrtc::stats::RtcStats;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if s.closing.load(Ordering::Relaxed) {
            return;
        }
        let Some(track) = s.video_track() else {
            return;
        };
        let Ok(stats) = track.get_stats().await else {
            continue;
        };
        let mut codecs = HashMap::new();
        let mut codec_id = None;
        for st in &stats {
            match st {
                RtcStats::Codec(k) => {
                    codecs.insert(k.rtc.id.clone(), k.codec.mime_type.clone());
                }
                RtcStats::OutboundRtp(o) if o.stream.kind == "video" => {
                    codec_id = Some(o.stream.codec_id.clone());
                }
                _ => {}
            }
        }
        let Some(mime) = codec_id.and_then(|id| codecs.get(&id).cloned()) else {
            continue;
        };
        let ours = *s.codec.lock();
        let negotiated = codec_from_mime(&mime);
        if negotiated == Some(ours) {
            return;
        }
        let Some(inner) = inner.upgrade() else {
            return;
        };
        let to = negotiated
            .filter(|c| s.caps.iter().any(|k| k.codec == codec_name(*c)))
            .unwrap_or(Codec::H264);
        log::warn!(
            "stream: the server negotiated {mime} for a {} stream; moving to {}",
            codec_name(ours),
            codec_name(to)
        );
        let _op = inner.op.lock().await;
        if let Err(e) = inner.switch_codec(&s, to).await {
            log::error!("stream: could not move to {}: {e}", codec_name(to));
            return;
        }
        inner.emit(VoiceEvent::StreamState {
            state: StreamState::Live,
            error: Some(format!(
                "Streaming in {} (the server did not take {})",
                codec_name(to),
                codec_name(ours)
            )),
        });
        return;
    }
}

#[cfg(any(target_os = "macos", windows))]
fn start_platform_capture(
    config: &CaptureConfig,
    frames: flux_stream::FrameSink,
    audio: Option<flux_stream::AudioSink>,
) -> flux_stream::Result<Box<dyn flux_stream::Capturer>> {
    flux_stream::platform::start_capture(config, frames, audio)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn start_platform_capture(
    _: &CaptureConfig,
    _: flux_stream::FrameSink,
    _: Option<flux_stream::AudioSink>,
) -> flux_stream::Result<Box<dyn flux_stream::Capturer>> {
    Err(flux_stream::StreamError::Platform(
        "no screen capture on this platform".into(),
    ))
}

async fn run_events(
    inner: std::sync::Weak<Inner>,
    s: Arc<Session>,
    mut events: UnboundedReceiver<RoomEvent>,
) {
    while let Some(event) = events.recv().await {
        let Some(inner) = inner.upgrade() else {
            return;
        };
        if s.closing.load(Ordering::Relaxed) {
            return;
        }
        match event {
            RoomEvent::E2eeStateChanged {
                participant: livekit::prelude::Participant::Local(p),
                state,
            } => inner.set_encryption(&s, &p.identity().0, state.into()),
            // A full reconnect republishes the tracks; nothing is sent until they are known to
            // be encrypted again (every new sender starts at index 0, so this also points it
            // at ours).
            RoomEvent::LocalTrackUnpublished { .. } => s.secure.store(false, Ordering::Relaxed),
            RoomEvent::LocalTrackPublished { .. } | RoomEvent::LocalTrackRepublished { .. } => {
                inner.secure(&s);
            }
            RoomEvent::Reconnecting => inner.set_state(&s, StreamState::Reconnecting, None),
            RoomEvent::Reconnected => {
                inner.secure(&s);
                inner.set_state(&s, StreamState::Live, None);
            }
            RoomEvent::Disconnected { reason } => {
                let me = inner.clone();
                let reason = format!("{reason:?}");
                let s2 = s.clone();
                inner.rt.spawn(async move {
                    let _op = me.op.lock().await;
                    let current = {
                        let mut slot = me.session.lock();
                        match slot.as_ref() {
                            Some(c) if Arc::ptr_eq(c, &s2) => slot.take(),
                            _ => None,
                        }
                    };
                    if let Some(c) = current {
                        me.close(&c, Some(reason)).await;
                    }
                });
                return;
            }
            _ => {}
        }
    }
}

/// Counter values at the previous tick, for per-second rates.
#[derive(Default, Clone, Copy)]
struct Prev {
    at: Option<Instant>,
    captured: u64,
    repeated: u64,
    encoded: u64,
    bytes: u64,
    layer_bytes: [u64; MAX_LAYERS],
}

async fn run_stats(inner: std::sync::Weak<Inner>, s: Arc<Session>) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut prev = Prev::default();
    loop {
        tick.tick().await;
        let Some(inner) = inner.upgrade() else {
            return;
        };
        if s.closing.load(Ordering::Relaxed) {
            return;
        }
        let stats = snapshot(&s, Some(&mut prev)).await;
        inner.emit(VoiceEvent::StreamStats {
            stats: Box::new(stats),
        });
    }
}

async fn snapshot(s: &Session, prev: Option<&mut Prev>) -> StreamStats {
    use livekit::webrtc::stats::RtcStats;
    let c = &s.counters;
    let get = |a: &std::sync::atomic::AtomicU64| a.load(Ordering::Relaxed);
    let mut out = StreamStats {
        state: *s.state.lock(),
        codec: codec_name(*s.codec.lock()).into(),
        negotiated_codec: s.negotiated.lock().clone(),
        mode: format!("{:?}", s.request.mode).to_lowercase(),
        capture_width: s.capture_size.0,
        capture_height: s.capture_size.1,
        width: c.width.load(Ordering::Relaxed),
        height: c.height.load(Ordering::Relaxed),
        fps: c.fps.load(Ordering::Relaxed),
        encode_ms: c.encode_us_mean.load(Ordering::Relaxed) as f32 / 1000.0,
        encode_max_ms: c.encode_us_max.load(Ordering::Relaxed) as f32 / 1000.0,
        target_kbps: get(&c.target_bps) as f32 / 1000.0,
        first_target_kbps: get(&c.first_target_bps) as f32 / 1000.0,
        preset_kbps: s.preset_bps as f32 / 1000.0,
        encoder_kbps: get(&c.encoder_bps) as f32 / 1000.0,
        frames_captured: get(&c.captured),
        frames_repeated: get(&c.repeated),
        frames_encoded: get(&c.encoded),
        frames_sent: get(&c.sent),
        dropped_queue: get(&c.dropped_queue),
        dropped_encoder: get(&c.encoder_dropped) + get(&c.encoder_dropped_session),
        dropped_send: get(&c.dropped_send),
        skipped_rate: get(&c.skipped_rate),
        skipped_insecure: get(&c.skipped_insecure),
        keyframes: get(&c.keyframes),
        keyframe_requests: get(&c.keyframe_requests),
        resolution_changes: get(&c.resolution_changes),
        encoder_errors: get(&c.encoder_errors),
        audio_frames_sent: get(&c.audio_frames),
        layers: s
            .layers
            .lock()
            .iter()
            .enumerate()
            .map(|(i, l)| LayerStats {
                width: l.width,
                height: l.height,
                target_kbps: get(&c.layer_target_bps[i]) as f32 / 1000.0,
                encode_ms: c.layer_encode_us[i].load(Ordering::Relaxed) as f32 / 1000.0,
                dropped_encoder: get(&c.layer_dropped[i]),
                ..LayerStats::default()
            })
            .collect(),
        ..StreamStats::default()
    };
    if let Some(prev) = prev {
        let now = Instant::now();
        if let Some(at) = prev.at {
            let secs = now.duration_since(at).as_secs_f32().max(0.001);
            out.capture_fps = (out.frames_captured - prev.captured) as f32 / secs;
            out.repeat_fps = (out.frames_repeated - prev.repeated) as f32 / secs;
            out.encoded_fps = (out.frames_encoded - prev.encoded) as f32 / secs;
            out.bitrate_kbps = (get(&c.bytes) - prev.bytes) as f32 * 8.0 / 1000.0 / secs;
            for (i, l) in out.layers.iter_mut().enumerate() {
                l.bitrate_kbps =
                    (get(&c.layer_bytes[i]) - prev.layer_bytes[i]) as f32 * 8.0 / 1000.0 / secs;
            }
        }
        *prev = Prev {
            at: Some(now),
            captured: out.frames_captured,
            repeated: out.frames_repeated,
            encoded: out.frames_encoded,
            bytes: get(&c.bytes),
            layer_bytes: std::array::from_fn(|i| get(&c.layer_bytes[i])),
        };
    }
    let track = s.video_track();
    let stats = match &track {
        Some(t) => t.get_stats().await.ok(),
        None => None,
    };
    if let Some(stats) = stats {
        let mut codecs = HashMap::new();
        let mut codec_id = None;
        for st in &stats {
            match st {
                RtcStats::Codec(k) => {
                    codecs.insert(k.rtc.id.clone(), k.codec.mime_type.clone());
                }
                RtcStats::OutboundRtp(o) if o.stream.kind == "video" => {
                    out.rtp_frames_encoded += o.outbound.frames_encoded as u64;
                    out.rtp_frames_sent += o.outbound.frames_sent as u64;
                    out.rtp_key_frames += o.outbound.key_frames_encoded as u64;
                    out.packets_sent += o.sent.packets_sent;
                    out.retransmitted_packets += o.outbound.retransmitted_packets_sent;
                    out.nack_count += o.outbound.nack_count as u64;
                    out.pli_count += o.outbound.pli_count as u64;
                    out.fir_count += o.outbound.fir_count as u64;
                    if o.sent.packets_sent > 0 {
                        out.packet_send_delay_ms = (o.outbound.total_packet_send_delay * 1000.0
                            / o.sent.packets_sent as f64)
                            as f32;
                    }
                    out.quality_limitation =
                        format!("{:?}", o.outbound.quality_limitation_reason).to_lowercase();
                    codec_id = Some(o.stream.codec_id.clone());
                }
                RtcStats::RemoteInboundRtp(r) if r.stream.kind == "video" => {
                    out.rtt_ms = (r.remote_inbound.round_trip_time * 1000.0) as f32;
                    out.fraction_lost = r.remote_inbound.fraction_lost as f32;
                }
                RtcStats::CandidatePair(p) if p.candidate_pair.nominated => {
                    out.available_outgoing_kbps =
                        (p.candidate_pair.available_outgoing_bitrate / 1000.0) as f32;
                }
                _ => {}
            }
        }
        if let Some(mime) = codec_id.and_then(|id| codecs.get(&id)) {
            out.negotiated_codec = mime.clone();
        }
        out.dropped_webrtc = out.frames_sent.saturating_sub(out.rtp_frames_encoded + 1);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_fit_the_capture_inside_their_box() {
        assert_eq!(
            capture_size((3456, 2234), StreamPreset::P1440x60),
            (2228, 1440)
        );
        assert_eq!(
            capture_size((1920, 1080), StreamPreset::P1440x60),
            (1920, 1080)
        );
        // Source: the display's own size, at most 4K worth of pixels.
        assert_eq!(
            capture_size((3456, 2234), StreamPreset::Source),
            (3456, 2234)
        );
        let (w, h) = capture_size((4112, 2658), StreamPreset::Source);
        assert!(w * h <= 3840 * 2160 && (w as f64 / h as f64 - 4112.0 / 2658.0).abs() < 0.01);
    }

    #[test]
    fn simulcast_layers_step_under_the_stream() {
        assert!(layer_configs((2560, 1440), 60, 20_000_000, 1, None).is_empty());
        let l = layer_configs((3456, 2234), 60, 34_000_000, 3, Some(1.2));
        let sizes: Vec<_> = l.iter().map(|l| (l.width, l.height)).collect();
        assert_eq!(sizes, vec![(1114, 720), (1670, 1080), (3456, 2234)]);
        assert!(l[0].max_bps < l[1].max_bps && l[1].max_bps < l[2].max_bps);
        let l = layer_configs((1920, 1080), 60, 12_000_000, 3, None);
        let sizes: Vec<_> = l.iter().map(|l| (l.width, l.height)).collect();
        assert_eq!(sizes, vec![(640, 360), (1280, 720), (1920, 1080)]);
        assert_eq!(
            layer_configs((2560, 1440), 60, 20_000_000, 2, None).len(),
            2
        );
        // An encoder that can't carry the display's size and its copies: the largest steps
        // down (H.264 in low-latency mode, about 2 ns per pixel).
        let l = layer_configs((3456, 2234), 60, 34_000_000, 3, Some(2.0));
        assert_eq!((l[2].width, l[2].height), (2228, 1440));
        // ... and its bitrate is its own size's, not the display's.
        assert_eq!(l[2].max_bps, StreamPreset::Source.bitrate(2228, 1440, 60));
        assert!(l[2].max_bps < 20_000_000 && l[1].max_bps < l[2].max_bps);
        let options = video_options(Codec::H264, 34_000_000, 60, &l);
        assert_eq!(
            options.video_encoding.map(|e| e.max_bitrate),
            Some(l[2].max_bps)
        );
    }

    #[test]
    fn source_bitrate_follows_the_table() {
        let p = StreamPreset::Source;
        let b = p.bitrate(2560, 1440, 60);
        assert!((19_000_000..21_000_000).contains(&b), "{b}");
        assert!(p.bitrate(3456, 2234, 120) <= 50_000_000);
        assert_eq!(p.bitrate(640, 360, 30), 6_000_000);
    }

    #[test]
    fn requests_parse_from_the_app() {
        let r: StreamRequest = serde_json::from_str(
            r#"{"url":"ws://x","token":"t","targetId":"display:1","preset":"1440p120","mode":"detail","codec":"h264","audio":false}"#,
        )
        .unwrap();
        assert_eq!(r.preset, StreamPreset::P1440x120);
        assert_eq!(r.mode, StreamMode::Detail);
        assert_eq!(r.codec, StreamCodec::H264);
        assert!(!r.audio && r.cursor);
        assert_eq!(r.layers, 0);
        assert_eq!(
            parse_synthetic("synthetic:2560x1440@120"),
            Some((2560, 1440, 120))
        );
    }
}
