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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use flux_stream::{CaptureConfig, Codec, ContentMode, SizeBudget, TargetKind};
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

pub use ladder::{floor_bps, low_layer, rungs};
use pipeline::{Counters, Pipeline, PipelineConfig, SlotHandle};

use crate::e2ee::{self, EncryptionState, FrameKeys, KeyStore};
use crate::events::{EventSink, VoiceEvent};
use crate::VoiceError;

/// Quality presets (docs/STREAMING.md, "Quality"). The size is a ceiling in pixels and lines
/// (`capture_size`): the capture keeps its aspect ratio within both.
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

    /// How big the capture may be, whatever the target's shape (`capture_size`).
    fn budget(self) -> SizeBudget {
        match self.limits().0 {
            None => SizeBudget::SOURCE,
            Some((w, h)) => SizeBudget::of_16_9(w, h),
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
    /// `<userId>-stream` for the signed-in user: the only identity the stream may have. Any
    /// other, at connect or later, ends it (`e2ee::check_identity`).
    pub expected_identity: String,
    /// From [`StreamClient::targets`].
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
    /// The home upload each copy of the stream may use, in kbps (absent or 0: no limit), until
    /// [`StreamClient::set_upload_cap`] says otherwise (docs/STREAMING.md, "Upload").
    #[serde(default)]
    pub upload_cap_kbps: Option<u32>,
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

/// The stream's pipeline, once a second: what each stage did, and where frames were lost. Every
/// rate is measured over the last second; the preset's own size and frame rate (what was asked
/// for) are `target_*`, and `fps` is the encoder's setting, never a measurement.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStats {
    pub codec: String,
    pub mode: String,
    pub capture_width: u32,
    pub capture_height: u32,
    /// What the preset asks for: the capture's size, at this frame rate.
    pub target_fps: u32,
    /// What the encoder runs at now (the ladder's rung and frame rate setting).
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// What holds the stream under its preset: "" (nothing), "bandwidth" (the streamer's own
    /// upload), "upload" (the server's budget over the copies it sends), "encoder" (too slow for
    /// a bigger size), "drops" (the encoder dropped frames), "noEncoder" (no session opens at
    /// the bigger sizes).
    pub held_by: String,
    /// Over the last second: new frames captured, access units out, frames WebRTC sent (the top
    /// layer).
    pub capture_fps: f32,
    pub encoded_fps: f32,
    pub sent_fps: f32,
    /// What went out for the top layer over the last second, headers and retransmissions
    /// included.
    pub sent_kbps: f32,
    pub keyframes: u64,
    /// Time in the hardware encoder per frame, mean and worst over the last second.
    pub encode_ms: f32,
    pub encode_max_ms: f32,
    /// Encoded bitrate over the last second, and the network's target.
    pub bitrate_kbps: f32,
    pub target_kbps: f32,
    /// Lost to capture outrunning the encoder (the newest frame was taken instead).
    pub dropped_queue: u64,
    /// Dropped by the hardware encoder.
    pub dropped_encoder: u64,
    /// Refused by LiveKit's encoded source.
    pub dropped_send: u64,
    /// Handed to WebRTC but not sent (dropped before its pass-through encoder).
    pub dropped_webrtc: u64,
    /// Mean time packets waited in the pacer.
    pub packet_send_delay_ms: f32,
    pub rtt_ms: f32,
    pub fraction_lost: f32,
    pub quality_limitation: String,
    /// The lower simulcast layer (docs/STREAMING.md, "Layers"): its size (0 without one), frames
    /// WebRTC sent and what went out for it over the last second, and WebRTC's bitrate for it (0
    /// while it leaves the layer out).
    pub low_width: u32,
    pub low_height: u32,
    pub low_fps: f32,
    pub low_kbps: f32,
    pub low_target_kbps: f32,
    /// Lower-layer access units that never went out (dropped by its encoder, or late).
    pub low_lost: u64,
}

struct Session {
    room: Room,
    identity: String,
    request: StreamRequest,
    capture_size: (u32, u32),
    fps: u32,
    preset_bps: u64,
    caps: Vec<StreamCaps>,
    codec: Mutex<Codec>,
    video: Mutex<Option<(LocalVideoTrack, NativeVideoSource)>>,
    audio: Option<(NativeAudioSource, LocalAudioTrack)>,
    pipeline: Mutex<Option<Pipeline>>,
    /// The publication's lower simulcast layer (size, bitrate), if it has one.
    low: Mutex<Option<((u32, u32), u64)>>,
    counters: Arc<Counters>,
    secure: Arc<AtomicBool>,
    /// The home upload each copy may use, bits a second (0: no limit); the encode loop reads it.
    upload_cap: Arc<AtomicU64>,
    state: Mutex<StreamState>,
    closing: AtomicBool,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    encryption: Mutex<HashMap<String, EncryptionState>>,
}

impl Session {
    fn video_track(&self) -> Option<LocalVideoTrack> {
        self.video.lock().as_ref().map(|(t, _)| t.clone())
    }
}

struct Inner {
    events: EventSink,
    keys: KeyStore,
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
/// application-limited link.
///
/// When more is in flight than the congestion window allows, libwebrtc by default drops
/// frames before the encoder (`DropFrame:true`). Dropping a pre-encoded frame breaks the
/// reference chain: the pass-through then holds every frame until a keyframe, which on a
/// congested link is exactly what it cannot afford, and the next drop starts it over (with
/// an 8 Mbps uplink, ten keyframes in the stream's first second). With `DropFrame:false` the
/// window lowers the encoder's target instead, which the encoder follows within a frame.
fn apply_transport_trials() {
    use webrtc_sys::flux::set_field_trial;
    set_field_trial("WebRTC-ProbingScreenshareBwe", "2.5,300,80,40,-60,3");
    set_field_trial(
        "WebRTC-CongestionWindow",
        "QueueSize:350,MinBitrate:30000,DropFrame:false",
    );
    // An ICE route change (the connection settling on another candidate pair, often a few
    // hundred ms in) resets the estimator to the start bitrate; with this it resets to the
    // lower of the start and its current estimate instead of jumping above a slow link.
    // Measured with an 8 Mbps uplink at 1440p60: without it the reset sent the estimate back to
    // 14 Mbps, the queue overflowed and the target collapsed to 0.3 Mbps for nine seconds
    // (p95 latency 1 s, 159 frames lost); with it, no frame lost and steady p95 25 ms.
    set_field_trial("WebRTC-Bwe-SafeResetOnRouteChange", "Enabled");
    // The loss-based estimator (v2) blames loss above 5% on the rate: past it, the instant
    // upper bound is 100 kbps over (loss - 0.05) and the loss it accepts as the link's own
    // shrinks towards 5% as the rate grows. Random loss of 5% crosses that whenever a window
    // comes out a little higher, and the estimate fell: 34.8 to 5.2 Mbps at 3456x2234@60 and
    // 33.6 to 15.8 at 1440p120 (harness, 5% random uplink loss). With both offsets at 10% the
    // same runs hold the full rate throughout, while a real bottleneck still sets it (the delay
    // signal, and loss over 10%): an 8 Mbps uplink holds 8.1 to 8.9 Mbps either way.
    set_field_trial(
        "WebRTC-Bwe-LossBasedBweV2",
        "Enabled:true,InherentLossUpperBoundOffset:0.1,InstantUpperBoundLossOffset:0.1",
    );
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
            keys: KeyStore::default(),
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

    /// The hardware encoders, up to the size the attached displays stream at (measured the first
    /// time, about a second, then kept: `flux_stream::set_caps_file`).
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

    /// The home upload each copy of the running stream may use, in kbps (0: no limit): the
    /// server's stream upload budget over the copies it sends, which the app works out as
    /// viewers come and go (docs/STREAMING.md, "Upload"). The encoder holds under it within a
    /// frame; far under the current size's floor it steps down a size, as for a low estimate.
    pub fn set_upload_cap(&self, kbps: u32) -> Result<(), VoiceError> {
        let Some(s) = self.inner.session() else {
            return Err(VoiceError::Stream("not streaming".into()));
        };
        s.upload_cap
            .store(u64::from(kbps) * 1000, Ordering::Relaxed);
        Ok(())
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
            .spawn_blocking(move || inner.keys.install_key(&identity, index, key))
            .await
            .map_err(|e| VoiceError::Stream(e.to_string()))
    }

    /// The stream's sender switches to the key at `index` (set it on `e2ee_execute`). Until it
    /// is set, nothing the stream sends can be decrypted: LiveKit drops every frame.
    pub fn set_stream_send_key_index(&self, index: u32) -> Result<(), VoiceError> {
        let send = self.inner.keys.lock().set_send_index(index)?;
        if let Some(s) = self.inner.session() {
            e2ee::apply_send_index(&s.room, send);
        }
        // The stream only sends: every other slot it holds is a key it is done with
        // (docs/E2EE.md, "The key schedule").
        self.retire_other_slots(Some(index));
        Ok(())
    }

    /// The stream's sender goes back to no key (the call's group reset, failed, or is being
    /// joined anew): LiveKit drops every frame until [`Self::set_stream_send_key_index`] picks
    /// one again. Every key it held is overwritten.
    pub fn clear_stream_send_key(&self) {
        let send = self.inner.keys.lock().clear_send_index();
        if let Some(s) = self.inner.session() {
            e2ee::apply_send_index(&s.room, send);
        }
        self.retire_other_slots(None);
    }

    /// Overwrites, in the background (a PBKDF2 run each), every slot but `keep`.
    fn retire_other_slots(&self, keep: Option<u32>) {
        let (provider, writes) = self.inner.keys.lock().retain_send_slot(keep);
        if writes.is_empty() {
            return;
        }
        let inner = self.inner.clone();
        self.inner
            .rt
            .spawn_blocking(move || inner.keys.apply_all(&provider, writes));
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

fn platform_caps() -> Vec<StreamCaps> {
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

fn stream_error(e: flux_stream::StreamError) -> VoiceError {
    VoiceError::Stream(e.to_string())
}

/// The capture size for a preset (Source: at most 4K worth of pixels, the rule the encoder probe
/// sizes itself by, `flux_stream::source_size`). A named preset is a number of pixels and of
/// lines, whatever the target's shape: at most its 16:9 size's pixels (2560 x 1440's for 1440p,
/// which its bitrate is for) and at most its lines on the short side, aspect ratio kept, never
/// scaled up. A 16:9 display gets the 16:9 size; a 32:9 5120 x 1440 display gets 3620 x 1018 at
/// 1440p (fitting the 2560 x 1440 box by width gave 2560 x 720, half the pixels the preset is
/// named and paid for).
fn capture_size(native: (u32, u32), preset: StreamPreset) -> (u32, u32) {
    flux_stream::fit_within(native, Some(preset.budget()))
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

fn video_options(
    codec: Codec,
    bps: u64,
    fps: u32,
    low: Option<((u32, u32), u64)>,
) -> TrackPublishOptions {
    TrackPublishOptions {
        source: TrackSource::Screenshare,
        video_codec: match codec {
            Codec::Av1 => VideoCodec::AV1,
            Codec::Hevc => VideoCodec::H265,
            Codec::H264 => VideoCodec::H264,
        },
        video_encoder: VideoEncoderBackend::PreEncoded,
        video_encoding: Some(VideoEncoding {
            max_bitrate: bps,
            max_framerate: fps as f64,
        }),
        // The hardware encoder's stream, and below it (docs/STREAMING.md, "Layers") a second
        // encoder's smaller one, which the server sends a viewer whose connection can't carry the
        // stream. Resolution steps of the top layer happen in its encoder.
        simulcast: low.is_some(),
        simulcast_layers: low
            .map(|((w, h), low_bps)| vec![VideoPreset::new(w, h, low_bps, fps as f64)]),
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
        let send_index = self.keys.lock().send_index();
        let ok = e2ee::local_encrypted(&s.room, send_index) == Some(true);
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
        let id = req.target_id.clone();
        let t = tokio::task::spawn_blocking(move || {
            platform_targets().map(|l| l.into_iter().find(|t| t.id == id))
        })
        .await
        .map_err(|e| VoiceError::Stream(e.to_string()))??
        .ok_or_else(|| VoiceError::Stream(format!("{} is gone", req.target_id)))?;
        let (size, refresh) = (capture_size((t.width, t.height), req.preset), t.refresh_hz);
        let fps = limit_fps.map_or(refresh, |f| f.min(refresh)).clamp(1, 144);
        let bps = req.preset.bitrate(size.0, size.1, fps);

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

        let options = room_options(&self.keys.lock());
        let (room, events) = Room::connect(&req.url, &req.token, options)
            .await
            .map_err(|e| VoiceError::LiveKit(e.to_string()))?;
        if let Err(e) = e2ee::check_identity(&room, &req.expected_identity) {
            log::error!("{e}; not streaming");
            let _ = room.close().await;
            return Err(e);
        }
        let local = room.local_participant();
        let identity = local.identity().0;

        // Video: the first codec the server takes.
        let mut published = None;
        let mut last_error = String::new();
        while !codecs.is_empty() {
            let codec = codecs.remove(0);
            match publish_video(&local, codec, size, bps, fps).await {
                Ok(v) => {
                    published = Some((codec, v));
                    break;
                }
                Err(e) => {
                    log::warn!("stream: the server did not take {}: {e}", codec_name(codec));
                    last_error = e;
                }
            }
        }
        let Some((codec, (video_track, video, low))) = published else {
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
            capture_size: size,
            fps,
            preset_bps: bps,
            caps,
            codec: Mutex::new(codec),
            video: Mutex::new(Some((video_track, video))),
            audio,
            pipeline: Mutex::new(None),
            low: Mutex::new(low),
            counters: Arc::new(Counters::default()),
            secure: Arc::new(AtomicBool::new(false)),
            upload_cap: Arc::new(AtomicU64::new(
                u64::from(req.upload_cap_kbps.unwrap_or(0)) * 1000,
            )),
            state: Mutex::new(StreamState::Starting),
            closing: AtomicBool::new(false),
            tasks: Mutex::new(Vec::new()),
            encryption: Mutex::new(HashMap::new()),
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
        e2ee::apply_send_index(&session.room, self.keys.lock().send_index());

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
        Ok(StreamInfo {
            identity,
            codec: codec_name(codec),
            width,
            height,
            fps,
            bitrate_kbps: bps / 1000,
            audio: session.audio.is_some(),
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
        let slot = SlotHandle::new();
        let audio_sink = s
            .audio
            .as_ref()
            .map(|(source, _)| pipeline::audio_sink(source.clone(), s.secure.clone()));
        let frames = pipeline::frame_sink(&slot);
        let capturer = tokio::task::spawn_blocking(move || {
            flux_stream::platform::start_capture(
                &CaptureConfig {
                    target_id: req.target_id,
                    budget: Some(req.preset.budget()),
                    fps: Some(fps),
                    cursor: req.cursor,
                    audio: req.audio,
                },
                frames,
                audio_sink,
            )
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
                start_rung,
                low: *s.low.lock(),
            },
            video,
            capturer,
            &slot,
            s.secure.clone(),
            s.upload_cap.clone(),
            s.counters.clone(),
        )
        .map_err(VoiceError::Stream)?;
        *s.pipeline.lock() = Some(pipeline);
        Ok(sizes[start_rung.min(sizes.len() - 1)])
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
        let (track, video, low) = publish_video(&local, codec, s.capture_size, s.preset_bps, s.fps)
            .await
            .map_err(VoiceError::LiveKit)?;
        *s.codec.lock() = codec;
        *s.video.lock() = Some((track, video));
        *s.low.lock() = low;
        self.secure(s);
        self.start_media(s).await?;
        e2ee::apply_send_index(&s.room, self.keys.lock().send_index());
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

/// Publishes the stream's video track in `codec` from a fresh pre-encoded source, with its lower
/// simulcast layer ([`low_layer`]) when the stream is big enough for one, which it returns. The
/// estimator starts near the stream's bitrate rather than at 300 kbps (the server's answer does
/// not carry the SDK's start bitrate for every codec); the start is set for this publication
/// only: the encode thread clears it once WebRTC's first target arrives.
#[allow(clippy::type_complexity)]
async fn publish_video(
    local: &LocalParticipant,
    codec: Codec,
    size: (u32, u32),
    bps: u64,
    fps: u32,
) -> Result<
    (
        LocalVideoTrack,
        NativeVideoSource,
        Option<((u32, u32), u64)>,
    ),
    String,
> {
    // Not for AV1: its pass-through keeps one stream's dependency structure.
    let low = (codec != Codec::Av1)
        .then(|| low_layer(codec, size, fps, bps))
        .flatten();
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
    // seconds).
    let low_bps = low.map_or(0, |(_, b)| b);
    webrtc_sys::flux::set_video_start_bitrate(((bps + low_bps) as f64 * 0.3 / 1000.0) as u32);
    webrtc_sys::flux::set_video_max_bitrate(max_bitrate_kbps(bps + low_bps));
    match local
        .publish_track(
            LocalTrack::Video(track.clone()),
            video_options(codec, bps, fps, low),
        )
        .await
    {
        Ok(p) => {
            log::info!(
                "stream: published {} ({:?}){}",
                codec_name(codec),
                p.mime_type(),
                low.map_or(String::new(), |((w, h), b)| format!(
                    ", lower layer {w}x{h} at {} kbps",
                    b / 1000
                ))
            );
            Ok((track, video, low))
        }
        Err(e) => {
            webrtc_sys::flux::set_video_start_bitrate(0);
            Err(e.to_string())
        }
    }
}

/// The transport's ceiling for a stream whose video needs at most `video_bps`: room for the
/// audio, packet overhead and retransmissions above it. libwebrtc probes up to it (without one,
/// only to 5 Mbps, and a probe's result replaces the estimate).
fn max_bitrate_kbps(video_bps: u64) -> u32 {
    ((video_bps as f64 * 1.3 + 500_000.0) / 1000.0) as u32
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
        // A reconnect (or any update from the server) may have given the stream another
        // identity: it ends rather than go on as someone else.
        if let Err(e) = e2ee::check_identity(&s.room, &s.identity) {
            log::error!("{e}; ending the stream");
            end_session(&inner, &s, e.to_string());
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
                end_session(&inner, &s, format!("{reason:?}"));
                return;
            }
            _ => {}
        }
    }
}

/// Closes `s` in the background (closing it aborts its event task), if it is still the stream.
fn end_session(inner: &Arc<Inner>, s: &Arc<Session>, reason: String) {
    let me = inner.clone();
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
}

/// Counter values at the previous tick, for per-second rates.
#[derive(Default, Clone, Copy)]
struct Prev {
    at: Option<Instant>,
    captured: u64,
    encoded: u64,
    bytes: u64,
    /// WebRTC's counts for the top layer and the lower one: frames sent, bytes out.
    top_frames: u64,
    top_bytes: u64,
    low_frames: u64,
    low_bytes: u64,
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
        let stats = snapshot(&s, &mut prev).await;
        inner.emit(VoiceEvent::StreamStats {
            stats: Box::new(stats),
        });
    }
}

async fn snapshot(s: &Session, prev: &mut Prev) -> StreamStats {
    use livekit::webrtc::stats::RtcStats;
    let c = &s.counters;
    let get = |a: &std::sync::atomic::AtomicU64| a.load(Ordering::Relaxed);
    let (captured, encoded, sent, bytes) = (
        get(&c.captured),
        get(&c.encoded),
        get(&c.sent),
        get(&c.bytes),
    );
    let mut out = StreamStats {
        codec: codec_name(*s.codec.lock()).into(),
        mode: format!("{:?}", s.request.mode).to_lowercase(),
        capture_width: c.capture_width.load(Ordering::Relaxed),
        capture_height: c.capture_height.load(Ordering::Relaxed),
        target_fps: s.fps,
        held_by: c.held.lock().unwrap().as_str().into(),
        keyframes: get(&c.keyframes),
        low_width: c.low_width.load(Ordering::Relaxed),
        low_height: c.low_height.load(Ordering::Relaxed),
        low_target_kbps: get(&c.low_target_bps) as f32 / 1000.0,
        low_lost: get(&c.low_lost),
        width: c.width.load(Ordering::Relaxed),
        height: c.height.load(Ordering::Relaxed),
        fps: c.fps.load(Ordering::Relaxed),
        encode_ms: c.encode_us_mean.load(Ordering::Relaxed) as f32 / 1000.0,
        encode_max_ms: c.encode_us_max.load(Ordering::Relaxed) as f32 / 1000.0,
        target_kbps: get(&c.target_bps) as f32 / 1000.0,
        dropped_queue: get(&c.dropped_queue),
        dropped_encoder: get(&c.encoder_dropped) + get(&c.encoder_dropped_session),
        dropped_send: get(&c.dropped_send),
        ..StreamStats::default()
    };
    let now = Instant::now();
    let secs = prev
        .at
        .map(|at| now.duration_since(at).as_secs_f32().max(0.001));
    if let Some(secs) = secs {
        out.capture_fps = (captured - prev.captured) as f32 / secs;
        out.encoded_fps = (encoded - prev.encoded) as f32 / secs;
        out.bitrate_kbps = (bytes - prev.bytes) as f32 * 8.0 / 1000.0 / secs;
    }
    let mut next = Prev {
        at: Some(now),
        captured,
        encoded,
        bytes,
        ..*prev
    };
    let track = s.video_track();
    let stats = match &track {
        Some(t) => t.get_stats().await.ok(),
        None => None,
    };
    if let Some(stats) = stats {
        // The top layer is the outbound stream with the highest RID (f, h, q; none without
        // simulcast), the rest the lower layer.
        let rank = |rid: &str| match rid {
            "q" => 0,
            "h" => 1,
            "f" => 2,
            _ => 3,
        };
        let outbound: Vec<_> = stats
            .iter()
            .filter_map(|st| match st {
                RtcStats::OutboundRtp(o) if o.stream.kind == "video" => Some(o),
                _ => None,
            })
            .collect();
        let top_rank = outbound.iter().map(|o| rank(&o.outbound.rid)).max();
        let (mut low_frames, mut low_bytes) = (0u64, 0u64);
        for o in &outbound {
            let frames = u64::from(o.outbound.frames_sent);
            let wire = o.sent.bytes_sent + o.outbound.header_bytes_sent;
            if Some(rank(&o.outbound.rid)) != top_rank {
                low_frames += frames;
                low_bytes += wire;
                continue;
            }
            out.dropped_webrtc = sent.saturating_sub(u64::from(o.outbound.frames_encoded) + 1);
            if o.sent.packets_sent > 0 {
                out.packet_send_delay_ms = (o.outbound.total_packet_send_delay * 1000.0
                    / o.sent.packets_sent as f64) as f32;
            }
            out.quality_limitation =
                format!("{:?}", o.outbound.quality_limitation_reason).to_lowercase();
            if let Some(secs) = secs {
                out.sent_fps = frames.saturating_sub(prev.top_frames) as f32 / secs;
                out.sent_kbps = wire.saturating_sub(prev.top_bytes) as f32 * 8.0 / 1000.0 / secs;
            }
            next.top_frames = frames;
            next.top_bytes = wire;
        }
        if let Some(secs) = secs {
            out.low_fps = low_frames.saturating_sub(prev.low_frames) as f32 / secs;
            out.low_kbps = low_bytes.saturating_sub(prev.low_bytes) as f32 * 8.0 / 1000.0 / secs;
        }
        next.low_frames = low_frames;
        next.low_bytes = low_bytes;
        for st in &stats {
            if let RtcStats::RemoteInboundRtp(r) = st {
                if r.stream.kind == "video" {
                    out.rtt_ms = (r.remote_inbound.round_trip_time * 1000.0) as f32;
                    out.fraction_lost = r.remote_inbound.fraction_lost as f32;
                }
            }
        }
    }
    *prev = next;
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
        assert_eq!(
            capture_size((3840, 2160), StreamPreset::P1080x60),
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

    /// A 32:9 display at 1440p streamed at 2560 x 720 (fitted to the box by width): half the
    /// pixels the preset is named and paid for (20 Mbps), and 720p gave 1280 x 360.
    #[test]
    fn presets_are_pixels_and_lines_on_wide_and_tall_targets() {
        let at = |native, preset| capture_size(native, preset);
        // 32:9 (5120 x 1440): the preset's pixels, at the display's shape.
        assert_eq!(at((5120, 1440), StreamPreset::P1440x60), (3620, 1018));
        assert_eq!(at((5120, 1440), StreamPreset::P1440x120), (3620, 1018));
        assert_eq!(at((5120, 1440), StreamPreset::P1080x60), (2714, 764));
        assert_eq!(at((5120, 1440), StreamPreset::P720x60), (1810, 508));
        // 21:9 (3440 x 1440).
        assert_eq!(at((3440, 1440), StreamPreset::P1440x60), (2968, 1242));
        // Never more pixels than the preset's 16:9 size, never more lines, never scaled up.
        for native in [
            (5120, 1440),
            (3440, 1440),
            (3456, 2234),
            (2560, 1600),
            (1080, 1920),
            (7680, 2160),
        ] {
            for (preset, (bw, bh)) in [
                (StreamPreset::P1440x60, (2560u32, 1440u32)),
                (StreamPreset::P1080x60, (1920, 1080)),
                (StreamPreset::P720x60, (1280, 720)),
            ] {
                let (w, h) = at(native, preset);
                // Rounding to even sides may add a few pixels (2226 x 932 for 1080p at 21:9).
                assert!(
                    w * h <= bw * bh / 1000 * 1002,
                    "{native:?} {preset:?}: {w}x{h}"
                );
                assert!(w.min(h) <= bh, "{native:?} {preset:?}: {w}x{h}");
                assert!(
                    w <= native.0 && h <= native.1,
                    "{native:?} {preset:?}: {w}x{h}"
                );
                assert!(w % 2 == 0 && h % 2 == 0);
                let aspect = |(a, b): (u32, u32)| a as f64 / b as f64;
                assert!((aspect((w, h)) / aspect(native) - 1.0).abs() < 0.01);
            }
        }
        // A portrait window inside the preset's pixels and lines streams at its own size.
        assert_eq!(at((1080, 1920), StreamPreset::P1440x60), (1080, 1920));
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
            r#"{"url":"ws://x","token":"t","expectedIdentity":"me-stream","targetId":"display:1","preset":"1440p120","mode":"detail","codec":"h264","audio":false}"#,
        )
        .unwrap();
        assert_eq!(r.preset, StreamPreset::P1440x120);
        assert_eq!(r.mode, StreamMode::Detail);
        assert_eq!(r.codec, StreamCodec::H264);
        assert!(!r.audio && r.cursor);
        assert_eq!(r.upload_cap_kbps, None);
        let r: StreamRequest = serde_json::from_str(
            r#"{"url":"ws://x","token":"t","expectedIdentity":"me-stream","targetId":"display:1","uploadCapKbps":12000}"#,
        )
        .unwrap();
        assert_eq!(r.upload_cap_kbps, Some(12_000));
        // Without the identity it must have, a stream doesn't start.
        assert!(serde_json::from_str::<StreamRequest>(
            r#"{"url":"ws://x","token":"t","targetId":"display:1"}"#
        )
        .is_err());
    }
}
