//! The voice client: the audio runtime plus the LiveKit call, behind the API
//! the desktop shell (and the headless harness) drives.
//!
//! The client owns a small Tokio runtime for LiveKit (signalling, room
//! events, one task per remote audio track) and a 20 Hz ticker for speaking
//! indicators and stats. The audio runtime runs while a call or the mic test
//! needs it, and the ticker only while the audio runtime does.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use flux_audio::ns::{NoiseSuppressor, NsOptions};
use flux_audio::NsModel;
use futures_util::StreamExt;
use livekit::e2ee::{E2eeOptions, EncryptionType};
use livekit::options::{AudioEncoding, TrackPublishOptions};
use livekit::prelude::*;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::audio_stream::native::NativeAudioStream;
use parking_lot::{Condvar, Mutex};
use rtrb::Producer;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::task::JoinHandle;

use crate::audio::{AudioConfig, AudioRuntime, DeviceNotice, DeviceNotify};
use crate::backend::{AudioBackend, DeviceList};
use crate::e2ee::{self, EncryptionState, FrameKeys};
use crate::events::{ConnectionState, EchoStats, EventSink, Participant, VoiceEvent, VoiceStats};
use crate::models::{self, display_name, ModelEntry};
use crate::playout::PlayoutConfig;
use crate::settings::{SettingsPatch, VoiceSettings};
use crate::speaking::SpeakingTracker;
use crate::{VoiceError, RATE};

pub struct ClientConfig {
    pub backend: Arc<dyn AudioBackend>,
    pub settings: VoiceSettings,
    pub ns_options: NsOptions,
    pub playout: PlayoutConfig,
    pub events: EventSink,
}

fn default_bitrate() -> u32 {
    64_000
}

/// Joins the voice room with a token from `POST /api/voice/token`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinRequest {
    pub url: String,
    pub token: String,
    /// Opus ceiling for the microphone, bits/s (the channel's bitrate).
    #[serde(default = "default_bitrate")]
    pub bitrate: u32,
    #[serde(default)]
    pub dtx: bool,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub deafened: bool,
    /// Saved per-user volumes, by identity.
    #[serde(default)]
    pub volumes: HashMap<String, f32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinInfo {
    pub identity: String,
    pub name: String,
}

struct RemoteSource {
    identity: String,
    track: RemoteAudioTrack,
    source_id: u64,
    level: Arc<AtomicU32>,
    /// The receive task, when libwebrtc's own timer drives the track.
    task: Option<JoinHandle<()>>,
}

/// A remote track's decoded audio, drained by the playout right after it
/// pulls the device-clock tick: the NativeAudioStream's sink has the frame
/// by then, so it is polled once without a waker.
struct PulledTrack {
    stream: NativeAudioStream,
    level: Arc<AtomicU32>,
    peak_db: f32,
    dropped: Arc<AtomicU64>,
}

impl crate::playout::PulledSource for PulledTrack {
    fn drain(&mut self, out: &mut Producer<f32>) -> usize {
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        let mut written = 0;
        while let std::task::Poll::Ready(Some(frame)) =
            futures_util::Stream::poll_next(std::pin::Pin::new(&mut self.stream), &mut cx)
        {
            let (db, wrote) = write_frame(&frame.data, out, &self.dropped);
            written += wrote;
            self.peak_db = level_step(self.peak_db, db);
            self.level.store(self.peak_db.to_bits(), Ordering::Relaxed);
        }
        written
    }
}

/// Writes one decoded frame into a playout ring (dropping it when full);
/// returns its level in dBFS and how many samples went in.
fn write_frame(data: &[i16], tx: &mut Producer<f32>, dropped: &AtomicU64) -> (f32, usize) {
    let n = data.len();
    let mut energy = 0.0f32;
    let mut wrote = 0;
    if tx.slots() >= n {
        if let Ok(chunk) = tx.write_chunk_uninit(n) {
            chunk.fill_from_iter(data.iter().map(|&s| {
                let v = s as f32 / 32768.0;
                energy += v * v;
                v
            }));
            wrote = n;
        }
    } else {
        dropped.fetch_add(n as u64, Ordering::Relaxed);
        energy = data.iter().map(|&s| (s as f32 / 32768.0).powi(2)).sum();
    }
    (10.0 * (energy / n.max(1) as f32 + 1e-15).log10(), wrote)
}

/// Instant attack, 1 dB per 10 ms decay: the 50 ms indicator poll sees
/// every syllable.
fn level_step(peak_db: f32, db: f32) -> f32 {
    if db > peak_db {
        db
    } else {
        (peak_db - 1.0).max(db)
    }
}

/// libwebrtc's receive-side figures for the remote audio tracks, summed:
/// what the network and NetEq (the jitter buffer) did before playout.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiveStats {
    pub tracks: u32,
    pub packets_received: u64,
    pub packets_lost: i64,
    pub total_samples_received: u64,
    /// Samples NetEq had to synthesize (loss or late packets)...
    pub concealed_samples: u64,
    /// ...of which during silence (inaudible).
    pub silent_concealed_samples: u64,
    pub concealment_events: u64,
    /// Time stretching NetEq applied to manage its buffer.
    pub accelerate_removed_samples: u64,
    pub decelerate_inserted_samples: u64,
    /// Mean jitter buffer delay, ms.
    pub jitter_buffer_ms: f64,
    /// Network jitter, ms.
    pub jitter_ms: f64,
    /// Decoded samples the playout ring had no room for.
    pub playout_dropped_samples: u64,
    /// NACKs this client sent for remote audio, and the retransmissions
    /// that came back.
    pub nack_count: u64,
    pub retransmitted_packets: u64,
}

/// What libwebrtc reports for the microphone's outgoing stream: the codec
/// negotiated (its SDP format line shows Opus's mode: no `stereo=1` means
/// mono, which libwebrtc encodes in VoIP mode; `useinbandfec=1` and
/// `usedtx=1` show FEC and DTX) and the packets sent.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendStats {
    /// "audio/opus", or "audio/red" when redundancy is negotiated.
    pub mime_type: String,
    pub sdp_fmtp_line: String,
    pub channels: u32,
    /// The Opus codec's own format line when RED wraps it.
    pub opus_fmtp_line: String,
    pub packets_sent: u64,
    pub bytes_sent: u64,
    pub target_bitrate: f64,
    /// NACKs the server sent for the microphone, and packets resent.
    pub nack_count: u64,
    pub retransmitted_packets: u64,
}

struct Call {
    room: Room,
    identity: String,
    name: String,
    source: NativeAudioSource,
    mic: Mutex<LocalAudioTrack>,
    publication: Mutex<Option<LocalTrackPublication>>,
    bitrate: AtomicU32,
    /// DTX as the user set it; gating turns it on as well.
    dtx: bool,
    /// DTX the current publication uses.
    published_dtx: AtomicBool,
    remote: Mutex<HashMap<TrackSid, RemoteSource>>,
    last_participants: Mutex<Vec<Participant>>,
    events_task: Mutex<Option<JoinHandle<()>>>,
    closing: AtomicBool,
    state: Mutex<ConnectionState>,
    dropped_samples: Arc<AtomicU64>,
    /// Frame encryption as last reported, by identity (ours included).
    encryption: Mutex<HashMap<String, EncryptionState>>,
}

struct Inner {
    backend: Arc<dyn AudioBackend>,
    events: EventSink,
    playout: PlayoutConfig,
    settings: Mutex<VoiceSettings>,
    ns_options: Mutex<NsOptions>,
    audio: Mutex<Option<Arc<AudioRuntime>>>,
    /// The noise model the next audio runtime starts with, in its built
    /// state: built ahead ([`VoiceClient::prepare_noise_model`]) or the one
    /// the last runtime ran, kept for the rest of the session so a call or
    /// the mic test starts without building it (DPDFNet-2: about 0.5 s).
    /// Dropped when the model setting or the models directory changes.
    kept_model: Mutex<Option<Box<dyn NoiseSuppressor>>>,
    /// Building the noise model ahead of the next runtime; `prepared` wakes
    /// a runtime start waiting for that build. Taken before `kept_model` and
    /// the settings when held with them.
    prepare: Mutex<Prepare>,
    prepared: Condvar,
    /// Held while the audio runtime starts or stops (slow, blocking).
    audio_lifecycle: Mutex<()>,
    call: Mutex<Option<Arc<Call>>>,
    /// Serializes join, leave and republish.
    op: tokio::sync::Mutex<()>,
    mic_test: AtomicBool,
    muted: AtomicBool,
    deafened: AtomicBool,
    gains: Mutex<HashMap<String, Arc<AtomicU32>>>,
    /// Why the default model was replaced this session (it stays replaced
    /// until the app restarts or the user picks a model).
    fallback: Mutex<Option<String>>,
    /// Frame keys and the send index for the next or current call.
    e2ee: Mutex<FrameKeys>,
    /// Wakes the ticker when the audio runtime starts: with nothing running
    /// it sleeps instead of waking 20 times a second.
    ticker_wake: Arc<tokio::sync::Notify>,
    rt: tokio::runtime::Handle,
}

/// The noise model built ahead of the next audio runtime.
#[derive(Default)]
struct Prepare {
    /// Keep the model the settings call for built while no runtime runs.
    on: bool,
    /// The model being built in the background, and the generation it was
    /// asked for in.
    building: Option<(NsModel, u64)>,
    /// Counts changes of the model setting and of the models directory: a
    /// build asked for before the latest is not kept.
    generation: u64,
}

/// Whether a built `model` is what a runtime that wants `wanted` builds:
/// that model, or the light one when `wanted`'s weights are missing (the
/// engine falls back to it).
fn fits(model: NsModel, wanted: NsModel, opts: &NsOptions) -> bool {
    model == wanted
        || (model == flux_audio::engine::fallback_model() && !wanted.is_available(opts))
}

pub struct VoiceClient {
    inner: Arc<Inner>,
    runtime: Option<tokio::runtime::Runtime>,
}

impl VoiceClient {
    pub fn new(config: ClientConfig) -> Result<Self, VoiceError> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("flux-voice-rt")
            .enable_all()
            .build()
            .map_err(|e| VoiceError::Audio(format!("cannot start the voice runtime: {e}")))?;
        let inner = Arc::new(Inner {
            backend: config.backend,
            events: config.events,
            playout: config.playout,
            settings: Mutex::new(config.settings),
            ns_options: Mutex::new(config.ns_options),
            audio: Mutex::new(None),
            kept_model: Mutex::new(None),
            prepare: Mutex::new(Prepare::default()),
            prepared: Condvar::new(),
            audio_lifecycle: Mutex::new(()),
            call: Mutex::new(None),
            op: tokio::sync::Mutex::new(()),
            mic_test: AtomicBool::new(false),
            muted: AtomicBool::new(false),
            deafened: AtomicBool::new(false),
            gains: Mutex::new(HashMap::new()),
            fallback: Mutex::new(None),
            e2ee: Mutex::new(FrameKeys::default()),
            ticker_wake: Arc::new(tokio::sync::Notify::new()),
            rt: runtime.handle().clone(),
        });
        runtime.spawn(ticker(Arc::downgrade(&inner), inner.ticker_wake.clone()));
        Ok(Self {
            inner,
            runtime: Some(runtime),
        })
    }

    async fn run<T: Send + 'static>(
        &self,
        f: impl std::future::Future<Output = T> + Send + 'static,
    ) -> T {
        self.inner.rt.spawn(f).await.expect("voice task panicked")
    }

    async fn blocking<T: Send + 'static>(&self, f: impl FnOnce() -> T + Send + 'static) -> T {
        self.inner
            .rt
            .spawn_blocking(f)
            .await
            .expect("voice task panicked")
    }

    pub fn devices(&self) -> DeviceList {
        self.inner.backend.devices()
    }

    pub fn models(&self) -> Vec<ModelEntry> {
        models::catalog(&self.inner.ns_options.lock())
    }

    pub fn settings(&self) -> VoiceSettings {
        self.inner.settings.lock().clone()
    }

    pub fn set_ns_options(&self, opts: NsOptions) {
        if let Some(a) = self.inner.audio() {
            a.set_ns_options(opts.clone());
        }
        *self.inner.ns_options.lock() = opts;
        // A kept model may have been loaded from the old directory.
        self.inner.forget_model();
    }

    /// Builds the noise model the settings call for in the background, off
    /// the calling, UI and audio threads, and keeps it, so the next call or
    /// mic test starts without building it (DPDFNet-2: about 0.5 s); from
    /// then on a change of model or models directory builds the new one the
    /// same way. Returns at once. Nothing is built while a call or the mic
    /// test runs (the engine has its model and hands it back after) or when
    /// the model is built or being built already.
    ///
    /// The desktop app calls it once the web client has sent the user's
    /// settings, as it starts.
    pub fn prepare_noise_model(&self) {
        self.inner.prepare.lock().on = true;
        self.inner.prepare_model();
    }

    /// Applies a settings change, live if audio is running. Switching the
    /// noise model builds it first (up to a few hundred ms) and resolves
    /// once the engine has it; the crossfade follows. With no call or mic
    /// test running, a new model is built in the background instead when
    /// [`Self::prepare_noise_model`] asked for that.
    pub async fn configure(&self, patch: SettingsPatch) -> Result<VoiceSettings, VoiceError> {
        let inner = self.inner.clone();
        self.blocking(move || inner.configure(patch)).await
    }

    pub async fn join(&self, req: JoinRequest) -> Result<JoinInfo, VoiceError> {
        let inner = self.inner.clone();
        self.run(async move { inner.join(req).await }).await
    }

    /// Leaves the call and drops its frame keys and send index: keys set
    /// from here on are for the next call.
    pub async fn leave(&self) {
        self.inner.e2ee.lock().reset();
        let inner = self.inner.clone();
        self.run(async move { inner.leave().await }).await
    }

    pub fn set_muted(&self, muted: bool) {
        self.inner.set_muted(muted);
    }

    pub fn set_deafened(&self, deafened: bool) {
        self.inner.set_deafened(deafened);
    }

    pub fn is_deafened(&self) -> bool {
        self.inner.deafened.load(Ordering::Relaxed)
    }

    pub fn in_call(&self) -> bool {
        self.inner.call.lock().is_some()
    }

    pub fn set_participant_volume(&self, identity: &str, volume: f32) {
        self.inner
            .gain_for(identity)
            .store(volume.clamp(0.0, 2.0).to_bits(), Ordering::Relaxed);
    }

    /// Installs `key` (the 32-byte frame secret from docs/E2EE.md) for
    /// participant `identity`, ourselves included, at ring index `index`
    /// (epoch mod 16). Remote keys decrypt as soon as they are in; our own is
    /// used for sending only once [`Self::set_send_key_index`] picks its
    /// index, so a key can go in when the epoch changes and be used at
    /// `e2ee_execute`. Works before a call too: the keys are for the next
    /// call, until [`Self::leave`] drops them.
    pub async fn set_e2ee_key(
        &self,
        identity: String,
        index: u32,
        key: Vec<u8>,
    ) -> Result<(), VoiceError> {
        e2ee::check_key(index, &key)?;
        let inner = self.inner.clone();
        // LiveKit derives the AES key here (PBKDF2, 100,000 rounds).
        self.blocking(move || inner.set_e2ee_key(&identity, index, key))
            .await;
        Ok(())
    }

    /// Our sender switches to the key at `index` (set it on `e2ee_execute`).
    /// Kept for every microphone published later in the call: republishing,
    /// LiveKit's own reconnects. Until it is set, nothing is sent.
    pub fn set_send_key_index(&self, index: u32) -> Result<(), VoiceError> {
        e2ee::check_index(index)?;
        let send = {
            let mut keys = self.inner.e2ee.lock();
            keys.set_send_index(index);
            keys.send_index()
        };
        if let Some(call) = self.inner.call() {
            apply_send_index(&call.room, send);
        }
        Ok(())
    }

    /// The channel bitrate changed: republishes the microphone with the new
    /// Opus ceiling (LiveKit offers no way to change it in place).
    pub async fn set_bitrate(&self, bitrate: u32) -> Result<(), VoiceError> {
        let inner = self.inner.clone();
        self.run(async move { inner.set_bitrate(bitrate).await })
            .await
    }

    /// The mic test: hear the processed microphone (works in and out of calls).
    pub async fn set_mic_test(&self, on: bool) -> Result<(), VoiceError> {
        let inner = self.inner.clone();
        self.blocking(move || inner.set_mic_test(on)).await
    }

    pub fn stats(&self) -> VoiceStats {
        self.inner.stats()
    }

    /// Makes LiveKit act as if the connection broke (`SignalReconnect`: a
    /// resume; `FullReconnect`: a new session that republishes the
    /// microphone). For the interop harness.
    #[doc(hidden)]
    pub async fn simulate_scenario(
        &self,
        scenario: livekit::SimulateScenario,
    ) -> Result<(), VoiceError> {
        let Some(call) = self.inner.call() else {
            return Err(VoiceError::LiveKit("not in a call".into()));
        };
        self.run(async move { call.room.simulate_scenario(scenario).await })
            .await
            .map_err(|e| VoiceError::LiveKit(e.to_string()))
    }

    /// Receive-side WebRTC statistics of the current call's remote audio.
    pub async fn receive_stats(&self) -> ReceiveStats {
        let inner = self.inner.clone();
        self.run(async move { inner.receive_stats().await }).await
    }

    /// The microphone's outgoing stream as libwebrtc reports it.
    pub async fn send_stats(&self) -> SendStats {
        let inner = self.inner.clone();
        self.run(async move { inner.send_stats().await }).await
    }

    /// Copies every processed frame before the gate into `frames`, and the
    /// gate's verdict on each into `verdicts` (1 sent live, 2 sent as
    /// pre-roll, 0 replaced by silence).
    pub async fn set_ungated_tap(
        &self,
        frames: Producer<f32>,
        verdicts: Producer<f32>,
    ) -> Result<(), VoiceError> {
        let inner = self.inner.clone();
        self.blocking(move || {
            inner
                .ensure_audio()?
                .set_ungated_tap(Some(crate::capture::GateTap { frames, verdicts }));
            Ok(())
        })
        .await
    }

    /// Records every frame as it is sent (silence while muted) into `tx`.
    /// For measurements; starts the audio runtime if needed.
    pub async fn set_send_tap(&self, tx: Option<Producer<f32>>) -> Result<(), VoiceError> {
        let inner = self.inner.clone();
        self.blocking(move || {
            inner.ensure_audio()?.set_tap(tx);
            Ok(())
        })
        .await
    }

    pub fn shutdown(&mut self) {
        let inner = self.inner.clone();
        if let Some(rt) = self.runtime.take() {
            rt.block_on(async move {
                let inner2 = inner.clone();
                inner
                    .rt
                    .spawn(async move { inner2.leave().await })
                    .await
                    .ok();
            });
            rt.shutdown_timeout(Duration::from_secs(2));
        }
        if let Some(a) = self.inner.audio.lock().take() {
            a.shutdown();
        }
    }
}

impl Drop for VoiceClient {
    fn drop(&mut self) {
        if let Some(rt) = self.runtime.take() {
            rt.shutdown_background();
        }
        if let Some(a) = self.inner.audio.lock().take() {
            a.shutdown();
        }
    }
}

/// Voice room options.
///
/// End-to-end encryption: every frame is AES-GCM encrypted with a key per
/// sender (`e2ee`, the per-participant key provider of [`FrameKeys`]), the
/// keys the call's MLS group hands in through [`VoiceClient::set_e2ee_key`]:
/// the same 32 bytes the web client gives its `FluxKeyProvider`
/// (src/lib/e2ee/livekit-keys.ts) and iOS its key provider, so all derive the
/// same AES key (PBKDF2 with LiveKit's default salt). Nothing else in the
/// audio path changes: frame encryption sits between the Opus encoder and
/// the packetizer, after all of flux-audio's processing, and decryption
/// between the depacketizer and NetEq.
fn room_options(e2ee: E2eeOptions) -> RoomOptions {
    let mut options = RoomOptions::default();
    options.encryption = Some(e2ee);
    // One peer connection per direction. In single-PC mode the SDK writes
    // `stereo=1` into every Opus line of its offer, including the
    // microphone's, and the server's answer can then hand it back: the
    // encoder switches to stereo music mode. Separate publisher and
    // subscriber connections keep the microphone mono and in VoIP mode.
    options.single_peer_connection = false;
    options.auto_subscribe = true;
    options.adaptive_stream = false;
    options.dynacast = false;
    options
}

fn publish_options(bitrate: u32, dtx: bool) -> TrackPublishOptions {
    TrackPublishOptions {
        source: TrackSource::Microphone,
        audio_encoding: Some(AudioEncoding {
            max_bitrate: bitrate as u64,
        }),
        dtx,
        // The SDK orders codecs only for video, so the microphone always
        // sends plain Opus. Asking for RED anyway makes a server that lists
        // `audio/red` register the track as RED and forward its Opus packets
        // to browsers as RED, which they decode to silence.
        red: false,
        ..TrackPublishOptions::default()
    }
}

fn source_options() -> AudioSourceOptions {
    // flux-audio already did echo cancellation, noise suppression and gain
    // control; libwebrtc must not do them again.
    AudioSourceOptions {
        echo_cancellation: false,
        noise_suppression: false,
        auto_gain_control: false,
    }
}

fn is_deafened(metadata: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(metadata)
        .ok()
        .and_then(|v| v.get("deafened").and_then(|d| d.as_bool()))
        .unwrap_or(false)
}

/// Points every local frame cryptor at the send index.
fn apply_send_index(room: &Room, index: i32) {
    let local = room.local_participant().identity();
    for ((identity, _), cryptor) in room.e2ee_manager().frame_cryptors() {
        if identity == local {
            cryptor.set_key_index(index);
        }
    }
}

/// Whether every local audio publication sends through an enabled frame
/// cryptor (pointed at the send index on the way); `None` with nothing
/// published. LiveKit attaches a cryptor only when the server's answer marks
/// the track encrypted, so a server that dropped the mark would otherwise get
/// the microphone in clear.
fn local_audio_encrypted(room: &Room, send_index: i32) -> Option<bool> {
    let local = room.local_participant();
    let identity = local.identity();
    let cryptors = room.e2ee_manager().frame_cryptors();
    let mut published = false;
    for (sid, publication) in local.track_publications() {
        if publication.kind() != TrackKind::Audio {
            continue;
        }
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

/// Whether a remote track will be decrypted: marked encrypted, with a frame
/// cryptor attached. Anything else is not played.
fn remote_audio_encrypted(
    room: &Room,
    identity: &ParticipantIdentity,
    sid: &TrackSid,
    encryption: EncryptionType,
) -> bool {
    encryption != EncryptionType::None
        && room
            .e2ee_manager()
            .frame_cryptors()
            .get(&(identity.clone(), sid.clone()))
            .is_some_and(|c| c.enabled())
}

impl Inner {
    fn emit(&self, e: VoiceEvent) {
        (self.events)(e);
    }

    fn audio(&self) -> Option<Arc<AudioRuntime>> {
        self.audio.lock().clone()
    }

    fn call(&self) -> Option<Arc<Call>> {
        self.call.lock().clone()
    }

    fn gain_for(&self, identity: &str) -> Arc<AtomicU32> {
        self.gains
            .lock()
            .entry(identity.to_string())
            .or_insert_with(|| Arc::new(AtomicU32::new(1f32.to_bits())))
            .clone()
    }

    fn set_e2ee_key(&self, identity: &str, index: u32, key: Vec<u8>) {
        let (provider, generation) = self.e2ee.lock().provider();
        e2ee::install(&provider, identity, index, key.clone());
        self.e2ee.lock().record(generation, identity, index, key);
    }

    /// Feeds the microphone to LiveKit only while every local audio
    /// publication is encrypted; otherwise nothing is sent and the UI hears
    /// why. Returns whether it is fed.
    fn secure_mic(&self, call: &Call) -> bool {
        let send_index = self.e2ee.lock().send_index();
        let encrypted = local_audio_encrypted(&call.room, send_index);
        let secure = encrypted == Some(true);
        if let Some(a) = self.audio() {
            a.set_publisher(secure.then(|| call.source.clone()));
        }
        if encrypted == Some(false) {
            log::error!("the microphone is not encrypted end to end; not sending it");
            self.set_encryption(call, &call.identity, true, EncryptionState::Unencrypted);
        }
        secure
    }

    /// Records a participant's frame encryption state and tells the UI when
    /// it changed.
    fn set_encryption(&self, call: &Call, identity: &str, is_local: bool, state: EncryptionState) {
        {
            let mut states = call.encryption.lock();
            if states.get(identity) == Some(&state) {
                return;
            }
            states.insert(identity.to_string(), state);
        }
        match state {
            EncryptionState::Ok | EncryptionState::New => {
                log::info!("frame encryption for {identity}: {state:?}")
            }
            _ => log::warn!("frame encryption for {identity}: {state:?}"),
        }
        self.emit(VoiceEvent::Encryption {
            identity: identity.to_string(),
            is_local,
            state,
        });
    }

    /// libwebrtc stops trying a participant's keys after repeated decryption
    /// failures, until one of them is set again. Their latest key goes in
    /// again (once a second while they fail), so when their sender moves to
    /// a key that matches (a new epoch, a reset) they are heard again.
    fn rearm_failed(&self, call: &Call) {
        let failed: Vec<String> = call
            .encryption
            .lock()
            .iter()
            .filter(|(id, s)| **s == EncryptionState::DecryptionFailed && **id != call.identity)
            .map(|(id, _)| id.clone())
            .collect();
        for identity in failed {
            let Some((provider, index, key)) = self.e2ee.lock().rearm(&identity) else {
                continue;
            };
            self.rt
                .spawn_blocking(move || e2ee::install(&provider, &identity, index, key));
        }
    }

    /// The model to run: the settings' choice, or the light model when the
    /// default had to be replaced this session.
    fn effective_model(&self, settings: &VoiceSettings) -> NsModel {
        if !settings.noise_model_manual && self.fallback.lock().is_some() {
            flux_audio::engine::fallback_model()
        } else {
            settings.model()
        }
    }

    /// What an audio runtime started now runs with.
    fn audio_config(&self) -> AudioConfig {
        let settings = self.settings.lock().clone();
        let mut config = settings.audio_config(self.playout);
        config.noise_model = self.effective_model(&settings);
        config.ns_options = self.ns_options.lock().clone();
        config
    }

    /// Starts the audio runtime if it is not running. Blocking.
    fn ensure_audio(self: &Arc<Self>) -> Result<Arc<AudioRuntime>, VoiceError> {
        let _guard = self.audio_lifecycle.lock();
        if let Some(a) = self.audio() {
            return Ok(a);
        }
        // A model being built ahead for these settings is waited for: the
        // rest of its build, rather than a second one.
        {
            let mut p = self.prepare.lock();
            while p.building.is_some_and(|(_, generation)| generation == p.generation) {
                self.prepared.wait(&mut p);
            }
        }
        let config = self.audio_config();
        // The model built ahead or kept from the last runtime, if it is the
        // one this runtime needs: the model setting's, or the light model
        // when the setting's weights are missing (what the engine builds).
        let kept = self
            .kept_model
            .lock()
            .take()
            .filter(|m| fits(m.model(), config.noise_model, &config.ns_options));
        let weak = Arc::downgrade(self);
        let notify: DeviceNotify = Arc::new(move |notice| {
            if let Some(me) = weak.upgrade() {
                let DeviceNotice::Changed { devices, status } = notice;
                me.emit(VoiceEvent::Devices { devices, status });
            }
        });
        let rt = AudioRuntime::start(self.backend.clone(), &config, notify, kept)?;
        log::info!(
            "voice engine: {} noise model, {} speech detector",
            rt.engine_stats().snapshot().model,
            rt.vad_backend()
        );
        rt.set_transmit(!self.muted.load(Ordering::Relaxed));
        rt.set_deafened(self.deafened.load(Ordering::Relaxed));
        // The engine falls back on its own when a model cannot be built
        // (DPDFNet-2 without its weights file); say so.
        let running = rt.engine_stats().snapshot().model;
        if running != config.noise_model {
            let msg = format!(
                "Using {}: the {} model file is missing",
                display_name(running),
                display_name(config.noise_model)
            );
            log::warn!("{msg}");
            *self.fallback.lock() = Some(msg.clone());
            self.emit(VoiceEvent::Model {
                model: running.id().to_string(),
                error: None,
                fallback: Some(msg),
            });
        }
        *self.audio.lock() = Some(rt.clone());
        self.ticker_wake.notify_one();
        Ok(rt)
    }

    /// The capture thread could not keep up with `slow`. When that is the
    /// automatically chosen default, switch to the light model for the rest
    /// of the session; a model the user picked is left alone.
    fn on_too_slow(self: &Arc<Self>, audio: Arc<AudioRuntime>, slow: NsModel) {
        let light = flux_audio::engine::fallback_model();
        let manual = self.settings.lock().noise_model_manual;
        if manual || slow != flux_audio::engine::default_model() || slow == light {
            log::info!("{slow} is not keeping up with real time on this computer");
            return;
        }
        let msg = format!(
            "Using {}: this computer is too slow for {}",
            display_name(light),
            display_name(slow)
        );
        {
            let mut fallback = self.fallback.lock();
            if fallback.is_some() {
                return;
            }
            *fallback = Some(msg.clone());
        }
        log::warn!("{msg}");
        let me = self.clone();
        self.rt
            .spawn_blocking(move || match audio.replace_noise_model(light) {
                Ok(()) => me.emit(VoiceEvent::Model {
                    model: light.id().to_string(),
                    error: None,
                    fallback: Some(msg),
                }),
                Err(e) => {
                    *me.fallback.lock() = None;
                    me.emit(VoiceEvent::Model {
                        model: slow.id().to_string(),
                        error: Some(e.to_string()),
                        fallback: None,
                    });
                }
            });
    }

    /// Stops the audio runtime when neither a call nor the mic test needs
    /// it. Blocking.
    fn release_audio(self: &Arc<Self>) {
        {
            let _guard = self.audio_lifecycle.lock();
            if self.call.lock().is_some() || self.mic_test.load(Ordering::Relaxed) {
                return;
            }
            let rt = self.audio.lock().take();
            if let Some(rt) = rt {
                let model = rt.shutdown();
                let replaced = std::mem::replace(&mut *self.kept_model.lock(), model);
                drop(replaced);
                self.emit(VoiceEvent::Stats {
                    stats: Box::new(self.stats()),
                });
            }
        }
        // No model came back (no runtime, or one that failed), or one the
        // settings no longer call for: build the one they do.
        self.prepare_model();
    }

    /// Drops the kept model (the next runtime runs another one, or loads it
    /// from another directory), and a build of it under way is not kept
    /// either; with [`VoiceClient::prepare_noise_model`] on, builds the one
    /// the settings call for now.
    fn forget_model(self: &Arc<Self>) {
        {
            let mut p = self.prepare.lock();
            p.generation += 1;
            // A runtime start waiting for that build goes on without it.
            self.prepared.notify_all();
        }
        let old = self.kept_model.lock().take();
        drop(old);
        self.prepare_model();
    }

    /// With [`VoiceClient::prepare_noise_model`] on, builds the model the
    /// settings call for on a thread of its own and keeps it for the next
    /// runtime, unless a runtime is running, starting or stopping (it has the
    /// model, and hands it back when it stops) or the model is kept or being
    /// built already.
    fn prepare_model(self: &Arc<Self>) {
        if !self.prepare.lock().on {
            return;
        }
        let Some(_lifecycle) = self.audio_lifecycle.try_lock() else {
            return;
        };
        if self.audio().is_some() {
            return;
        }
        let (config, generation, unfit) = {
            let mut p = self.prepare.lock();
            // A build under way checks again when it ends.
            if p.building.is_some() {
                return;
            }
            // Read under the lock: a change of model after it bumps the
            // generation, and this build is not kept.
            let config = self.audio_config();
            let mut kept = self.kept_model.lock();
            if kept
                .as_ref()
                .is_some_and(|m| fits(m.model(), config.noise_model, &config.ns_options))
            {
                return;
            }
            p.building = Some((config.noise_model, p.generation));
            (config, p.generation, kept.take())
        };
        drop(unfit);
        let model = config.noise_model;
        let me = Arc::downgrade(self);
        let spawned = std::thread::Builder::new()
            .name("flux-voice-model".into())
            .spawn(move || {
                let t = Instant::now();
                let built = std::panic::catch_unwind(|| crate::audio::build_noise_model(&config));
                let built = match built {
                    Ok(Ok(ns)) => {
                        log::info!(
                            "voice engine: {} built ahead in {} ms",
                            ns.model(),
                            t.elapsed().as_millis()
                        );
                        Some(ns)
                    }
                    Ok(Err(e)) => {
                        log::warn!("building {model} ahead failed: {e}");
                        None
                    }
                    Err(_) => {
                        log::warn!("building {model} ahead panicked");
                        None
                    }
                };
                match me.upgrade() {
                    Some(me) => me.prepared_model(generation, built),
                    None => drop(built),
                }
            });
        if let Err(e) = spawned {
            log::warn!("cannot start building {model} ahead: {e}");
            self.prepared_model(generation, None);
        }
    }

    /// A build ahead ended: keeps its model if the settings still call for
    /// it, wakes a runtime start waiting for it, and builds again when they
    /// changed meanwhile.
    fn prepared_model(self: &Arc<Self>, generation: u64, built: Option<Box<dyn NoiseSuppressor>>) {
        let (stale, unused) = {
            let mut p = self.prepare.lock();
            p.building = None;
            let stale = p.generation != generation;
            let unused = if stale {
                built
            } else {
                let mut kept = self.kept_model.lock();
                // A runtime that ran meanwhile may have handed one back.
                if kept.is_none() {
                    *kept = built;
                    None
                } else {
                    built
                }
            };
            self.prepared.notify_all();
            (stale, unused)
        };
        drop(unused);
        if stale {
            self.prepare_model();
        }
    }

    fn configure(self: &Arc<Self>, patch: SettingsPatch) -> Result<VoiceSettings, VoiceError> {
        let chose_model = patch.noise_model.is_some() && patch.noise_model_manual == Some(true);
        let (before, after) = {
            let mut s = self.settings.lock();
            let before = s.clone();
            s.apply(patch);
            (before, s.clone())
        };
        let model_before = self.effective_model(&before);
        if chose_model {
            // A choice the user makes sticks: no automatic replacement.
            *self.fallback.lock() = None;
        }
        let model_after = self.effective_model(&after);
        if model_after != model_before {
            // The next runtime runs another model (built now, ahead of it,
            // when no runtime runs and that was asked for).
            self.forget_model();
        }
        let Some(audio) = self.audio() else {
            return Ok(after);
        };
        if after.input_device != before.input_device {
            audio.set_input_device(after.input_device.clone());
        }
        if after.output_device != before.output_device {
            audio.set_output_device(after.output_device.clone());
        }
        if after.echo_cancellation != before.echo_cancellation {
            audio.set_echo_cancellation(after.echo_cancellation)?;
        }
        if after.auto_gain_control != before.auto_gain_control {
            audio.set_auto_gain(after.auto_gain_control)?;
        }
        if after.sensitivity != before.sensitivity {
            audio.set_vad(after.vad())?;
        }
        if after.voice_gating != before.voice_gating {
            audio.set_voice_gating(after.voice_gating);
            // Gating relies on DTX to stop sending in pauses.
            let me = self.clone();
            self.rt.spawn(async move {
                if let Err(e) = me.republish(None).await {
                    log::warn!("republishing the microphone failed: {e}");
                }
            });
        }
        audio.set_mic_gain(after.mic_volume);
        audio.set_master_volume(after.speaker_volume);
        if model_after != model_before {
            match audio.set_noise_model(model_after) {
                Ok(()) => self.emit(VoiceEvent::Model {
                    model: model_after.id().to_string(),
                    error: None,
                    fallback: None,
                }),
                Err(e) => {
                    self.emit(VoiceEvent::Model {
                        model: model_after.id().to_string(),
                        error: Some(e.to_string()),
                        fallback: None,
                    });
                    let mut s = self.settings.lock();
                    s.noise_model = before.noise_model.clone();
                    s.noise_model_manual = before.noise_model_manual;
                    return Err(e);
                }
            }
        }
        Ok(after)
    }

    fn set_mic_test(self: &Arc<Self>, on: bool) -> Result<(), VoiceError> {
        if on {
            self.mic_test.store(true, Ordering::Relaxed);
            match self.ensure_audio() {
                Ok(a) => a.set_loopback(true),
                Err(e) => {
                    self.mic_test.store(false, Ordering::Relaxed);
                    return Err(e);
                }
            }
        } else {
            self.mic_test.store(false, Ordering::Relaxed);
            if let Some(a) = self.audio() {
                a.set_loopback(false);
            }
            self.release_audio();
        }
        Ok(())
    }

    fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
        if let Some(a) = self.audio() {
            a.set_transmit(!muted);
        }
        if let Some(call) = self.call() {
            let mic = call.mic.lock().clone();
            // LiveKit signals the mute from a Tokio task; callers (UI
            // commands, the global key hook) need not be on a runtime.
            let _rt = self.rt.enter();
            if muted {
                mic.mute();
            } else {
                mic.unmute();
            }
            self.emit_participants(&call);
        }
    }

    fn set_deafened(&self, deafened: bool) {
        self.deafened.store(deafened, Ordering::Relaxed);
        if let Some(a) = self.audio() {
            a.set_deafened(deafened);
        }
        if let Some(call) = self.call() {
            let local = call.room.local_participant();
            let metadata = serde_json::json!({ "deafened": deafened }).to_string();
            self.rt.spawn(async move {
                if let Err(e) = local.set_metadata(metadata).await {
                    log::warn!("publishing deafen state failed: {e}");
                }
            });
            self.emit_participants(&call);
        }
    }

    async fn join(self: &Arc<Self>, req: JoinRequest) -> Result<JoinInfo, VoiceError> {
        let _op = self.op.lock().await;
        let previous = self.call.lock().take();
        if let Some(call) = previous {
            self.close_call(&call, None).await;
        }
        self.muted.store(req.muted, Ordering::Relaxed);
        self.deafened.store(req.deafened, Ordering::Relaxed);
        for (identity, volume) in &req.volumes {
            self.gain_for(identity)
                .store(volume.clamp(0.0, 2.0).to_bits(), Ordering::Relaxed);
        }
        self.emit(VoiceEvent::Connection {
            state: ConnectionState::Connecting,
            error: None,
        });

        // The engine starts while the room connects. The first call builds
        // the noise model (about 0.5 s for DPDFNet-2); later ones reuse it.
        let me = self.clone();
        let audio_start = self.rt.spawn_blocking(move || me.ensure_audio());
        let e2ee = self.e2ee.lock().options();
        let connected = Room::connect(&req.url, &req.token, room_options(e2ee)).await;
        let audio = audio_start
            .await
            .map_err(|e| VoiceError::Audio(e.to_string()))
            .and_then(|r| r);
        let (room, events) = match (connected, audio) {
            (Ok(c), Ok(_)) => c,
            (Err(e), _) => return Err(self.join_failed(VoiceError::LiveKit(e.to_string())).await),
            (Ok((room, _)), Err(e)) => {
                let _ = room.close().await;
                return Err(self.join_failed(e).await);
            }
        };
        let audio = self.audio().ok_or(VoiceError::NotRunning)?;

        let source = NativeAudioSource::new(source_options(), RATE, 1, 0);
        let mic = LocalAudioTrack::create_audio_track(
            "microphone",
            RtcAudioSource::Native(source.clone()),
        );
        if req.muted {
            mic.mute();
        }
        audio.set_transmit(!req.muted);
        audio.set_deafened(req.deafened);
        // The microphone feeds the source only once its publication is known
        // to be encrypted.
        audio.set_publisher(None);
        let local = room.local_participant();
        let dtx = req.dtx || self.settings.lock().voice_gating;
        let publication = match local
            .publish_track(
                LocalTrack::Audio(mic.clone()),
                publish_options(req.bitrate, dtx),
            )
            .await
        {
            Ok(p) => p,
            Err(e) => {
                let _ = room.close().await;
                return Err(self.join_failed(VoiceError::LiveKit(e.to_string())).await);
            }
        };
        if local_audio_encrypted(&room, self.e2ee.lock().send_index()) != Some(true) {
            let _ = room.close().await;
            let e = VoiceError::E2ee("the server did not take an encrypted microphone".into());
            return Err(self.join_failed(e).await);
        }
        audio.set_publisher(Some(source.clone()));
        if req.deafened {
            let _ = local
                .set_metadata(serde_json::json!({ "deafened": true }).to_string())
                .await;
        }

        let call = Arc::new(Call {
            identity: local.identity().0,
            name: local.name(),
            room,
            source,
            mic: Mutex::new(mic),
            publication: Mutex::new(Some(publication)),
            bitrate: AtomicU32::new(req.bitrate),
            dtx: req.dtx,
            published_dtx: AtomicBool::new(dtx),
            remote: Mutex::new(HashMap::new()),
            last_participants: Mutex::new(Vec::new()),
            events_task: Mutex::new(None),
            closing: AtomicBool::new(false),
            state: Mutex::new(ConnectionState::Connected),
            dropped_samples: Arc::new(AtomicU64::new(0)),
            encryption: Mutex::new(HashMap::new()),
        });
        *self.call.lock() = Some(call.clone());
        // A send index set while the call was being stored.
        apply_send_index(&call.room, self.e2ee.lock().send_index());
        let task = self
            .rt
            .spawn(run_events(Arc::downgrade(self), call.clone(), events));
        *call.events_task.lock() = Some(task);
        self.emit(VoiceEvent::Connection {
            state: ConnectionState::Connected,
            error: None,
        });
        self.emit_participants(&call);
        Ok(JoinInfo {
            identity: call.identity.clone(),
            name: call.name.clone(),
        })
    }

    async fn join_failed(self: &Arc<Self>, e: VoiceError) -> VoiceError {
        self.emit(VoiceEvent::Connection {
            state: ConnectionState::Disconnected,
            error: Some(e.to_string()),
        });
        let me = self.clone();
        let _ = self.rt.spawn_blocking(move || me.release_audio()).await;
        e
    }

    async fn leave(self: &Arc<Self>) {
        let _op = self.op.lock().await;
        let call = self.call.lock().take();
        if let Some(call) = call {
            self.close_call(&call, None).await;
        }
        let me = self.clone();
        let _ = self.rt.spawn_blocking(move || me.release_audio()).await;
    }

    /// The server or the network ended the call.
    async fn on_disconnected(self: &Arc<Self>, call: Arc<Call>, reason: String) {
        let _op = self.op.lock().await;
        let current = {
            let mut slot = self.call.lock();
            match slot.as_ref() {
                Some(c) if Arc::ptr_eq(c, &call) => slot.take(),
                _ => None,
            }
        };
        if let Some(call) = current {
            self.close_call(&call, Some(reason)).await;
            let me = self.clone();
            let _ = self.rt.spawn_blocking(move || me.release_audio()).await;
        }
    }

    async fn close_call(&self, call: &Arc<Call>, error: Option<String>) {
        call.closing.store(true, Ordering::Relaxed);
        let audio = self.audio();
        if let Some(a) = &audio {
            a.set_publisher(None);
        }
        let remote: Vec<RemoteSource> = call.remote.lock().drain().map(|(_, r)| r).collect();
        for r in remote {
            if let Some(t) = r.task {
                t.abort();
            }
            if let Some(a) = &audio {
                a.remove_source(r.source_id);
            }
        }
        let _ = call.room.close().await;
        if let Some(t) = call.events_task.lock().take() {
            t.abort();
        }
        *call.state.lock() = ConnectionState::Disconnected;
        self.emit(VoiceEvent::Connection {
            state: ConnectionState::Disconnected,
            error,
        });
        self.emit(VoiceEvent::Participants {
            participants: Vec::new(),
        });
    }

    async fn set_bitrate(self: &Arc<Self>, bitrate: u32) -> Result<(), VoiceError> {
        self.republish(Some(bitrate)).await
    }

    /// Publishes the microphone again when its bitrate or its DTX (on
    /// with gating) has to change: both are fixed at publish time. The
    /// source, and so the audio, carries on.
    async fn republish(self: &Arc<Self>, bitrate: Option<u32>) -> Result<(), VoiceError> {
        let _op = self.op.lock().await;
        let Some(call) = self.call() else {
            return Ok(());
        };
        let dtx = call.dtx || self.settings.lock().voice_gating;
        let old_bitrate = call.bitrate.load(Ordering::Relaxed);
        let bitrate = bitrate.unwrap_or(old_bitrate);
        if bitrate == old_bitrate && dtx == call.published_dtx.load(Ordering::Relaxed) {
            return Ok(());
        }
        call.bitrate.store(bitrate, Ordering::Relaxed);
        call.published_dtx.store(dtx, Ordering::Relaxed);
        // Nothing reaches the source until the new publication is known to
        // be encrypted; whatever happens, it is fed again only if what ends
        // up published is.
        if let Some(a) = self.audio() {
            a.set_publisher(None);
        }
        let published = self.publish_again(&call, bitrate, dtx).await;
        let secure = self.secure_mic(&call);
        published?;
        if !secure {
            return Err(VoiceError::E2ee(
                "the server did not take an encrypted microphone".into(),
            ));
        }
        Ok(())
    }

    async fn publish_again(&self, call: &Call, bitrate: u32, dtx: bool) -> Result<(), VoiceError> {
        let local = call.room.local_participant();
        let old = call.publication.lock().take();
        if let Some(old) = old {
            if let Err(e) = local.unpublish_track(&old.sid()).await {
                *call.publication.lock() = Some(old);
                return Err(VoiceError::LiveKit(e.to_string()));
            }
        }
        let mic = LocalAudioTrack::create_audio_track(
            "microphone",
            RtcAudioSource::Native(call.source.clone()),
        );
        if self.muted.load(Ordering::Relaxed) {
            let _rt = self.rt.enter();
            mic.mute();
        }
        let publication = local
            .publish_track(
                LocalTrack::Audio(mic.clone()),
                publish_options(bitrate, dtx),
            )
            .await
            .map_err(|e| VoiceError::LiveKit(e.to_string()))?;
        *call.mic.lock() = mic;
        *call.publication.lock() = Some(publication);
        Ok(())
    }

    fn participants(&self, call: &Call) -> Vec<Participant> {
        let mut list = vec![Participant {
            identity: call.identity.clone(),
            name: call.name.clone(),
            is_local: true,
            muted: self.muted.load(Ordering::Relaxed),
            deafened: self.deafened.load(Ordering::Relaxed),
        }];
        let mut remote: Vec<Participant> = call
            .room
            .remote_participants()
            .into_values()
            // Subscribe-only identities are watchers, not people in the channel.
            .filter(|p| p.permission().is_none_or(|perm| perm.can_publish))
            .map(|p| {
                let mic_live = p
                    .track_publications()
                    .values()
                    .any(|t| t.source() == TrackSource::Microphone && !t.is_muted());
                Participant {
                    identity: p.identity().0,
                    name: {
                        let n = p.name();
                        if n.is_empty() {
                            p.identity().0.chars().take(8).collect()
                        } else {
                            n
                        }
                    },
                    is_local: false,
                    muted: !mic_live,
                    deafened: is_deafened(&p.metadata()),
                }
            })
            .collect();
        remote.sort_by(|a, b| a.name.cmp(&b.name).then(a.identity.cmp(&b.identity)));
        list.extend(remote);
        list
    }

    fn emit_participants(&self, call: &Call) {
        let list = self.participants(call);
        let mut last = call.last_participants.lock();
        if *last != list {
            *last = list.clone();
            drop(last);
            self.emit(VoiceEvent::Participants { participants: list });
        }
    }

    fn add_remote(
        &self,
        call: &Arc<Call>,
        track: RemoteAudioTrack,
        publication: RemoteTrackPublication,
        participant: RemoteParticipant,
    ) {
        let Some(audio) = self.audio() else {
            return;
        };
        let identity = participant.identity().0;
        let level = Arc::new(AtomicU32::new((-150f32).to_bits()));
        let (source_id, task) = if audio.pulls_remote() {
            let stream = NativeAudioStream::new(track.rtc_track(), RATE as i32, 1);
            let source = PulledTrack {
                stream,
                level: level.clone(),
                peak_db: -150.0,
                dropped: call.dropped_samples.clone(),
            };
            let id = audio.add_pulled_source(self.gain_for(&identity), Box::new(source));
            (id, None)
        } else {
            let (id, tx) = audio.add_remote_source(self.gain_for(&identity));
            let task = self.rt.spawn(receive(
                track.clone(),
                tx,
                level.clone(),
                call.dropped_samples.clone(),
                self.playout.receive_jitter,
            ));
            (id, Some(task))
        };
        let old = call.remote.lock().insert(
            publication.sid(),
            RemoteSource {
                identity,
                track,
                source_id,
                level,
                task,
            },
        );
        if let Some(old) = old {
            if let Some(t) = old.task {
                t.abort();
            }
            audio.remove_source(old.source_id);
        }
    }

    fn remove_remote(&self, call: &Call, sid: &TrackSid) {
        if let Some(r) = call.remote.lock().remove(sid) {
            if let Some(t) = r.task {
                t.abort();
            }
            if let Some(a) = self.audio() {
                a.remove_source(r.source_id);
            }
        }
    }

    async fn receive_stats(&self) -> ReceiveStats {
        let Some(call) = self.call() else {
            return ReceiveStats::default();
        };
        let tracks: Vec<RemoteAudioTrack> = call
            .remote
            .lock()
            .values()
            .map(|r| r.track.clone())
            .collect();
        let mut out = ReceiveStats {
            playout_dropped_samples: call.dropped_samples.load(Ordering::Relaxed),
            ..ReceiveStats::default()
        };
        let (mut jb_delay, mut jb_emitted) = (0.0f64, 0u64);
        for track in tracks {
            let Ok(stats) = track.get_stats().await else {
                continue;
            };
            for s in stats {
                let livekit::webrtc::stats::RtcStats::InboundRtp(rtp) = s else {
                    continue;
                };
                if rtp.stream.kind != "audio" {
                    continue;
                }
                out.tracks += 1;
                out.packets_received += rtp.received.packets_received;
                out.packets_lost += rtp.received.packets_lost;
                out.jitter_ms = out.jitter_ms.max(rtp.received.jitter * 1000.0);
                out.nack_count += rtp.inbound.nack_count as u64;
                out.retransmitted_packets += rtp.inbound.retransmitted_packets_received;
                let i = &rtp.inbound;
                out.total_samples_received += i.total_samples_received;
                out.concealed_samples += i.concealed_samples;
                out.silent_concealed_samples += i.silent_concealed_samples;
                out.concealment_events += i.concealment_events;
                out.accelerate_removed_samples += i.removed_samples_for_acceleration;
                out.decelerate_inserted_samples += i.inserted_samples_for_deceleration;
                jb_delay += i.jitter_buffer_delay;
                jb_emitted += i.jitter_buffer_emitted_count;
            }
        }
        if jb_emitted > 0 {
            out.jitter_buffer_ms = jb_delay / jb_emitted as f64 * 1000.0;
        }
        out
    }

    async fn send_stats(&self) -> SendStats {
        let Some(call) = self.call() else {
            return SendStats::default();
        };
        let mic = call.mic.lock().clone();
        let Ok(stats) = mic.get_stats().await else {
            return SendStats::default();
        };
        use livekit::webrtc::stats::RtcStats;
        let mut out = SendStats::default();
        let mut codecs = HashMap::new();
        let mut codec_id = None;
        for s in &stats {
            match s {
                RtcStats::Codec(c) => {
                    codecs.insert(c.rtc.id.clone(), c.codec.clone());
                }
                RtcStats::OutboundRtp(o) if o.stream.kind == "audio" => {
                    out.packets_sent += o.sent.packets_sent;
                    out.bytes_sent += o.sent.bytes_sent;
                    out.target_bitrate = o.outbound.target_bitrate;
                    out.nack_count += o.outbound.nack_count as u64;
                    out.retransmitted_packets += o.outbound.retransmitted_packets_sent;
                    codec_id = Some(o.stream.codec_id.clone());
                }
                _ => {}
            }
        }
        if let Some(c) = codec_id.and_then(|id| codecs.get(&id)) {
            out.mime_type = c.mime_type.clone();
            out.sdp_fmtp_line = c.sdp_fmtp_line.clone();
            out.channels = c.channels;
        }
        if let Some(opus) = codecs
            .values()
            .find(|c| c.mime_type.eq_ignore_ascii_case("audio/opus"))
        {
            out.opus_fmtp_line = opus.sdp_fmtp_line.clone();
        }
        out
    }

    fn stats(&self) -> VoiceStats {
        let audio = self.audio();
        let call = self.call();
        let mut s = VoiceStats {
            running: audio.is_some(),
            mic_test: self.mic_test.load(Ordering::Relaxed),
            connection: call.as_ref().map(|c| *c.state.lock()),
            input_dbfs: -150.0,
            processed_dbfs: -150.0,
            playback_dbfs: -150.0,
            model: self
                .effective_model(&self.settings.lock().clone())
                .id()
                .to_string(),
            noise_fallback: self.fallback.lock().clone(),
            transmitting: !self.muted.load(Ordering::Relaxed),
            ..VoiceStats::default()
        };
        if let Some(call) = &call {
            s.remote_tracks = call.remote.lock().len() as u32;
        }
        let Some(a) = audio else {
            return s;
        };
        let e = a.engine_stats().snapshot();
        s.input_dbfs = e.input_dbfs;
        s.processed_dbfs = e.output_dbfs;
        s.speech_probability = e.speech_probability;
        s.voice_active = e.voice_active;
        s.model = e.model.id().to_string();
        s.switching = e.switching;
        s.capture_latency_ms = e.latency_samples as f32 / 48.0;
        s.echo = EchoStats {
            erl_db: e.echo.erl_db,
            erle_db: e.echo.erle_db,
            delay_ms: e.echo.delay_ms,
            residual_echo_likelihood: e.echo.residual_echo_likelihood,
        };
        s.echo_reference_dropped = e.render_dropped_samples;
        let c = &a.capture;
        s.process_ms = c.process_us.load(Ordering::Relaxed) as f32 / 1000.0;
        s.process_max_ms = c.process_max_us.load(Ordering::Relaxed) as f32 / 1000.0;
        s.input_latency_ms = c.input_latency_us.load(Ordering::Relaxed) as f32 / 1000.0;
        s.input_overflows = c.input_overflows.load(Ordering::Relaxed);
        s.frames_sent = c.sent_frames.load(Ordering::Relaxed);
        s.send_failures = c.send_failures.load(Ordering::Relaxed);
        let p = &a.playout.stats;
        s.output_latency_ms = p.device_latency_us.load(Ordering::Relaxed) as f32 / 1000.0;
        s.playout_buffer_ms = p.buffer_us.load(Ordering::Relaxed) as f32 / 1000.0;
        s.drift_ppm = p.drift_ppm.load(Ordering::Relaxed);
        s.playout_underruns = p.underruns.load(Ordering::Relaxed);
        s.playout_trimmed_ms = p.trimmed_samples.load(Ordering::Relaxed) as f32 / 48.0;
        s.playout_concealed_ms = p.concealed_samples.load(Ordering::Relaxed) as f32 / 48.0;
        s.playout_inserted_ms = p.inserted_samples.load(Ordering::Relaxed) as f32 / 48.0;
        s.playout_target_ms = p.target_us.load(Ordering::Relaxed) as f32 / 1000.0;
        s.playout_lead_ms = p.lead_us.load(Ordering::Relaxed) as f32 / 1000.0;
        s.device_underruns = p.device_underruns.load(Ordering::Relaxed);
        s.playout_pulls = p.pulls.load(Ordering::Relaxed);
        s.pulled_sources = p.pulled_sources.load(Ordering::Relaxed);
        s.limiter_blocks = p.limited_blocks.load(Ordering::Relaxed);
        s.gate_open = c.gate_open.load(Ordering::Relaxed);
        s.gate_openings = c.gate_openings.load(Ordering::Relaxed);
        s.preroll_frames = c.preroll_frames.load(Ordering::Relaxed);
        s.playback_dbfs = f32::from_bits(p.output_dbfs.load(Ordering::Relaxed));
        s.devices = a.device_status();
        s.aec_delay_ms = s.devices.aec_delay_ms;
        s
    }
}

/// Decodes one remote track into its playout ring and tracks its level,
/// when libwebrtc's own 10 ms timer drives remote audio (another client in
/// the process holds the device clock, or the pull is switched off).
async fn receive(
    track: RemoteAudioTrack,
    mut tx: Producer<f32>,
    level: Arc<AtomicU32>,
    dropped: Arc<AtomicU64>,
    jitter: Option<crate::playout::ReceiveJitter>,
) {
    let mut stream = NativeAudioStream::new(track.rtc_track(), RATE as i32, 1);
    let mut peak_db = -150.0f32;
    let mut rng = jitter.map(|j| j.seed | 1).unwrap_or(1);
    while let Some(frame) = stream.next().await {
        if let Some(j) = jitter {
            // xorshift64: a fixed sequence per seed.
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            if (rng % 1_000_000) as f32 / 1e6 < j.probability {
                let span = (j.max_ms.max(j.min_ms) - j.min_ms + 1) as u64;
                let ms = j.min_ms as u64 + (rng >> 32) % span;
                tokio::time::sleep(Duration::from_millis(ms)).await;
            }
        }
        let (db, _) = write_frame(&frame.data, &mut tx, &dropped);
        peak_db = level_step(peak_db, db);
        level.store(peak_db.to_bits(), Ordering::Relaxed);
    }
}

async fn run_events(inner: Weak<Inner>, call: Arc<Call>, mut events: UnboundedReceiver<RoomEvent>) {
    while let Some(event) = events.recv().await {
        let Some(inner) = inner.upgrade() else {
            return;
        };
        if call.closing.load(Ordering::Relaxed) {
            return;
        }
        match event {
            RoomEvent::TrackSubscribed {
                track: RemoteTrack::Audio(track),
                publication,
                participant,
            } => {
                let identity = participant.identity();
                let encryption = publication.encryption_type();
                if remote_audio_encrypted(&call.room, &identity, &publication.sid(), encryption) {
                    inner.add_remote(&call, track, publication, participant);
                } else {
                    // Fail closed: an unencrypted microphone is not played.
                    log::warn!(
                        "{identity} published audio without encryption ({encryption:?}); not playing it"
                    );
                    inner.set_encryption(&call, &identity.0, false, EncryptionState::Unencrypted);
                }
                inner.emit_participants(&call);
            }
            RoomEvent::TrackUnsubscribed {
                publication,
                participant,
                ..
            } => {
                inner.remove_remote(&call, &publication.sid());
                call.encryption.lock().remove(&participant.identity().0);
                inner.emit_participants(&call);
            }
            RoomEvent::ParticipantDisconnected(participant) => {
                call.encryption.lock().remove(&participant.identity().0);
                inner.emit_participants(&call);
            }
            RoomEvent::E2eeStateChanged { participant, state } => {
                let (identity, is_local) = match &participant {
                    livekit::prelude::Participant::Local(p) => (p.identity(), true),
                    livekit::prelude::Participant::Remote(p) => (p.identity(), false),
                };
                inner.set_encryption(&call, &identity.0, is_local, state.into());
            }
            // After a full reconnect LiveKit republishes the microphone on its
            // own: nothing reaches the source from the unpublish until the
            // new publication is known to be encrypted. Every sender it
            // creates starts at index 0, so the check also points it at ours.
            RoomEvent::LocalTrackUnpublished { .. } => {
                if let Some(a) = inner.audio() {
                    a.set_publisher(None);
                }
            }
            RoomEvent::LocalTrackPublished { .. } => {
                inner.secure_mic(&call);
            }
            RoomEvent::LocalTrackRepublished {
                previous_sid,
                publication,
                ..
            } => {
                {
                    let mut current = call.publication.lock();
                    if current.as_ref().is_some_and(|p| p.sid() == previous_sid) {
                        *current = Some(publication);
                    }
                }
                inner.secure_mic(&call);
            }
            RoomEvent::ParticipantConnected(_)
            | RoomEvent::TrackPublished { .. }
            | RoomEvent::TrackUnpublished { .. }
            | RoomEvent::TrackMuted { .. }
            | RoomEvent::TrackUnmuted { .. }
            | RoomEvent::ParticipantMetadataChanged { .. }
            | RoomEvent::ParticipantNameChanged { .. }
            | RoomEvent::ParticipantPermissionChanged { .. } => inner.emit_participants(&call),
            RoomEvent::Reconnecting => {
                *call.state.lock() = ConnectionState::Reconnecting;
                inner.emit(VoiceEvent::Connection {
                    state: ConnectionState::Reconnecting,
                    error: None,
                });
            }
            RoomEvent::Reconnected => {
                inner.secure_mic(&call);
                *call.state.lock() = ConnectionState::Connected;
                inner.emit(VoiceEvent::Connection {
                    state: ConnectionState::Connected,
                    error: None,
                });
                inner.emit_participants(&call);
            }
            RoomEvent::Disconnected { reason } => {
                let reason = format!("{reason:?}");
                let inner2 = inner.clone();
                let call2 = call.clone();
                // Not awaited here: closing the call aborts this task.
                inner
                    .rt
                    .spawn(async move { inner2.on_disconnected(call2, reason).await });
                return;
            }
            _ => {}
        }
    }
}

/// Speaking indicators (20 Hz) and stats (10 Hz during the mic test, 2 Hz
/// in calls). While neither a call nor the mic test runs there is nothing to
/// watch: after a last tick (which reports that nobody speaks any more) it
/// sleeps until the audio runtime starts again.
async fn ticker(inner: Weak<Inner>, wake: Arc<tokio::sync::Notify>) {
    let mut interval = tokio::time::interval(Duration::from_millis(50));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut tracker = SpeakingTracker::default();
    let mut n = 0u64;
    loop {
        interval.tick().await;
        let Some(inner) = inner.upgrade() else {
            return;
        };
        n += 1;
        let audio = inner.audio();
        let call = inner.call();
        let (levels, local) = match (&call, &audio) {
            (Some(call), Some(audio)) => {
                let mut by_identity: HashMap<String, f32> = HashMap::new();
                for r in call.remote.lock().values() {
                    let db = f32::from_bits(r.level.load(Ordering::Relaxed));
                    let e = by_identity.entry(r.identity.clone()).or_insert(-150.0);
                    *e = e.max(db);
                }
                let speaking = !inner.muted.load(Ordering::Relaxed)
                    && audio.capture.voice_active.load(Ordering::Relaxed);
                (
                    by_identity.into_iter().collect::<Vec<_>>(),
                    Some((call.identity.clone(), speaking)),
                )
            }
            _ => (Vec::new(), None),
        };
        let local = local.as_ref().map(|(id, s)| (id.as_str(), *s));
        if let Some(identities) = tracker.update(&levels, local, Instant::now()) {
            inner.emit(VoiceEvent::Speaking { identities });
        }
        if let Some(call) = &call {
            if n.is_multiple_of(20) {
                inner.rearm_failed(call);
            }
        }
        if let Some(audio) = &audio {
            if audio.capture.too_slow.swap(false, Ordering::Relaxed) {
                let c = &audio.capture;
                let index = c.slow_model.load(Ordering::Relaxed) as usize;
                let slow = NsModel::ALL[index % NsModel::ALL.len()];
                log::warn!(
                    "{slow} too slow: {} of 200 frames over 7 ms{}",
                    c.slow_frames.load(Ordering::Relaxed),
                    if c.slow_overflow.load(Ordering::Relaxed) {
                        ", capture overflowed"
                    } else {
                        ""
                    }
                );
                inner.on_too_slow(audio.clone(), slow);
            }
        }
        let every = if inner.mic_test.load(Ordering::Relaxed) {
            2
        } else if call.is_some() {
            10
        } else {
            0
        };
        if audio.is_some() && every > 0 && n.is_multiple_of(every) {
            inner.emit(VoiceEvent::Stats {
                stats: Box::new(inner.stats()),
            });
        }
        if audio.is_none() && call.is_none() {
            // `ensure_audio` stores the runtime before it notifies, and a
            // notification that comes before this wait is kept for it.
            drop(inner);
            wake.notified().await;
            interval.reset_immediately();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sim::{SimBackend, SimConfig};

    /// Stands for DeepFilterNet3 and counts the frames it processes.
    struct Counting(Arc<AtomicU64>);

    impl NoiseSuppressor for Counting {
        fn model(&self) -> NsModel {
            NsModel::DeepFilterNet3
        }
        fn latency_samples(&self) -> usize {
            0
        }
        fn process_frame(&mut self, _frame: &mut flux_audio::frame::Frame) {
            self.0.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn client_with(model: &str) -> VoiceClient {
        VoiceClient::new(ClientConfig {
            backend: Arc::new(SimBackend::new(SimConfig::default())),
            settings: VoiceSettings {
                noise_model: model.into(),
                noise_model_manual: true,
                ..VoiceSettings::default()
            },
            ns_options: NsOptions::default(),
            playout: PlayoutConfig::default(),
            events: Arc::new(|_| {}),
        })
        .unwrap()
    }

    /// The noise model outlives the audio runtime: the next run (a call or
    /// the mic test) runs the same instance instead of building another,
    /// and choosing another model drops it.
    #[test]
    fn the_noise_model_stays_loaded_between_runs() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let kept = |c: &VoiceClient| c.inner.kept_model.lock().as_ref().map(|m| m.model());

        // A real model: built by the first run, kept after it.
        let client = client_with("deepfilternet3");
        assert_eq!(kept(&client), None);
        rt.block_on(client.set_mic_test(true)).unwrap();
        assert_eq!(kept(&client), None, "in use");
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert_eq!(kept(&client), Some(NsModel::DeepFilterNet3));

        // The kept instance is the one the next run processes with.
        let frames = Arc::new(AtomicU64::new(0));
        *client.inner.kept_model.lock() = Some(Box::new(Counting(frames.clone())));
        rt.block_on(client.set_mic_test(true)).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        let during = frames.load(Ordering::Relaxed);
        assert!(during >= 10, "{during} frames through the kept model");
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert_eq!(kept(&client), Some(NsModel::DeepFilterNet3));
        rt.block_on(client.set_mic_test(true)).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert!(frames.load(Ordering::Relaxed) >= during + 10, "kept again");
        rt.block_on(client.set_mic_test(false)).unwrap();

        // Choosing another model drops it.
        rt.block_on(client.configure(SettingsPatch {
            noise_model: Some("rnnoise".into()),
            noise_model_manual: Some(true),
            ..Default::default()
        }))
        .unwrap();
        assert_eq!(kept(&client), None);
    }

    /// Waits until no model is being built ahead.
    fn wait_for_prepare(c: &VoiceClient) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while c.inner.prepare.lock().building.is_some() {
            assert!(Instant::now() < deadline, "the build ahead never ended");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Once asked (at launch), the client builds the settings' model before
    /// any run needs it, the first run takes it, and a change of model
    /// before the next run builds the new one.
    #[test]
    fn the_noise_model_is_built_ahead_once_asked() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let kept = |c: &VoiceClient| c.inner.kept_model.lock().as_ref().map(|m| m.model());
        let client = client_with("deepfilternet3");
        rt.block_on(client.configure(SettingsPatch {
            mic_volume: Some(0.9),
            ..Default::default()
        }))
        .unwrap();
        // Nothing is built until asked.
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(kept(&client), None);

        client.prepare_noise_model();
        wait_for_prepare(&client);
        assert_eq!(kept(&client), Some(NsModel::DeepFilterNet3));
        // Asking again builds nothing more.
        client.prepare_noise_model();
        assert!(client.inner.prepare.lock().building.is_none());

        rt.block_on(client.set_mic_test(true)).unwrap();
        assert_eq!(kept(&client), None, "in use");
        assert_eq!(
            client.stats().model,
            NsModel::DeepFilterNet3.id(),
            "the run's model"
        );
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert_eq!(kept(&client), Some(NsModel::DeepFilterNet3));

        rt.block_on(client.configure(SettingsPatch {
            noise_model: Some("rnnoise".into()),
            noise_model_manual: Some(true),
            ..Default::default()
        }))
        .unwrap();
        wait_for_prepare(&client);
        assert_eq!(kept(&client), Some(NsModel::RnNoise));
    }

    /// A run that starts while its model is being built ahead waits for
    /// that build and runs its model rather than building another; a build
    /// the settings moved away from meanwhile is not kept.
    #[test]
    fn a_run_waits_for_the_model_being_built_ahead() {
        let client = client_with("deepfilternet3");
        let inner = client.inner.clone();
        // A build ahead under way, as `prepare_model` marks one.
        let mark = |inner: &Inner| {
            let mut p = inner.prepare.lock();
            p.building = Some((NsModel::DeepFilterNet3, p.generation));
            p.generation
        };

        let generation = mark(&inner);
        let frames = Arc::new(AtomicU64::new(0));
        std::thread::scope(|s| {
            let start = s.spawn(|| inner.set_mic_test(true));
            std::thread::sleep(Duration::from_millis(300));
            assert!(!start.is_finished(), "the run waits for the build");
            assert!(inner.audio().is_none());
            inner.prepared_model(generation, Some(Box::new(Counting(frames.clone()))));
            start.join().unwrap().unwrap();
        });
        std::thread::sleep(Duration::from_millis(300));
        assert!(
            frames.load(Ordering::Relaxed) >= 10,
            "the run processes with the model built ahead"
        );
        inner.set_mic_test(false).unwrap();

        // The settings change while a build is under way: its model goes.
        inner.kept_model.lock().take();
        let generation = mark(&inner);
        inner.forget_model();
        inner.prepared_model(generation, Some(Box::new(Counting(frames.clone()))));
        assert!(inner.kept_model.lock().is_none());
    }

    /// The ticker sleeps while nothing runs, wakes when the audio runtime
    /// starts (stats at the mic test's 10 Hz) and goes back to sleep after.
    #[test]
    fn the_ticker_runs_only_while_audio_does() {
        let stats = Arc::new(AtomicU64::new(0));
        let client = VoiceClient::new(ClientConfig {
            backend: Arc::new(SimBackend::new(SimConfig::default())),
            settings: VoiceSettings {
                noise_model: "off".into(),
                noise_model_manual: true,
                ..VoiceSettings::default()
            },
            ns_options: NsOptions::default(),
            playout: PlayoutConfig::default(),
            events: {
                let stats = stats.clone();
                Arc::new(move |e| {
                    if matches!(e, VoiceEvent::Stats { .. }) {
                        stats.fetch_add(1, Ordering::Relaxed);
                    }
                })
            },
        })
        .unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(stats.load(Ordering::Relaxed), 0);
        rt.block_on(client.set_mic_test(true)).unwrap();
        std::thread::sleep(Duration::from_millis(700));
        let during = stats.load(Ordering::Relaxed);
        assert!(during >= 4, "{during} stats in 700 ms of mic test");
        rt.block_on(client.set_mic_test(false)).unwrap();
        // The runtime's last stats, then nothing.
        std::thread::sleep(Duration::from_millis(100));
        let after = stats.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(stats.load(Ordering::Relaxed), after);
        // And it wakes again.
        rt.block_on(client.set_mic_test(true)).unwrap();
        std::thread::sleep(Duration::from_millis(700));
        assert!(stats.load(Ordering::Relaxed) >= after + 4);
        rt.block_on(client.set_mic_test(false)).unwrap();
    }
}
