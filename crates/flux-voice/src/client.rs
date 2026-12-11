//! The voice client: the audio runtime plus the LiveKit call, behind the API
//! the desktop shell drives.
//!
//! The client owns a small Tokio runtime for LiveKit (signalling, room
//! events, one task per remote audio track) and a 20 Hz ticker for speaking
//! indicators and stats. The audio runtime runs while a call or the mic test
//! needs it, and the ticker only while the audio runtime does.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use flux_audio::ns::{NoiseSuppressor, NsOptions, Passthrough};
use flux_audio::{KeptGain, NsModel};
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

use crate::audio::{build_noise_model, AudioConfig, AudioRuntime, DeviceNotify};
use crate::backend::{AudioBackend, DeviceList};
use crate::cue::Cue;
use crate::e2ee::{self, E2eeGroup, EncryptionState, FrameState, KeyStore};
use crate::events::{
    ConnectionState, EchoStats, EventSink, NoiseOff, Participant, VoiceEvent, VoiceStats,
};
use crate::playout::SourceKind;
use crate::settings::{InputMode, SettingsPatch, VoiceSettings};
use crate::speaking::SpeakingTracker;
use crate::{VoiceError, RATE};

pub struct ClientConfig {
    pub backend: Arc<dyn AudioBackend>,
    pub settings: VoiceSettings,
    pub ns_options: NsOptions,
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
    /// The signed-in user's id: the only identity this client may have in the room. Any other,
    /// at connect or later, ends the call (`e2ee::check_identity`).
    pub expected_identity: String,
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

/// A key held to talk (push to talk) or to keep quiet (push to mute).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HoldKey {
    Talk,
    Mute,
}

/// Who reports a hold key: the desktop shell's global input hook (whatever
/// app is in front) or the app window's own key events (Flux in front). Each
/// holds the key on its own and the key counts as held while either does, so
/// neither has to be right alone and neither undoes what the other did: a
/// hook that never hears the key leaves the window's presses working, and
/// two reports of one press change nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HoldSource {
    Shell,
    Window,
}

impl HoldSource {
    fn bit(self) -> u8 {
        match self {
            Self::Shell => 1,
            Self::Window => 2,
        }
    }
}

/// Everything that decides whether the microphone is sent. Each layer is
/// kept on its own, so none can undo another: unmuting doesn't open push to
/// talk, letting go of push to mute doesn't unmute, the server's mute holds
/// whatever the user does.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct MicGate {
    /// The user's mute (the mute button, the toggle-mute key).
    muted: bool,
    deafened: bool,
    /// A moderator's mute or deafen, as the server's permissions say.
    server_muted: bool,
    server_deafened: bool,
    push_to_talk: bool,
    /// The [`HoldSource`]s holding the push-to-talk key, one bit each.
    talk: u8,
    /// The sources holding the push-to-mute key.
    hush: u8,
}

/// The push-to-talk sound a hold key's change of the gate plays: in a call,
/// "on" when it opened the microphone and "off" when it closed it, if that
/// sound is on in settings. A repeat, the other source's report of the same
/// press, or a press that moves nothing (push to talk while muted) plays
/// none: the sound follows the gate, never the key alone.
fn hold_cue(
    before: &MicGate,
    after: &MicGate,
    in_call: bool,
    settings: &VoiceSettings,
) -> Option<Cue> {
    if !in_call {
        return None;
    }
    let cue = Cue::for_change(before.transmit(), after.transmit())?;
    let on = match cue {
        Cue::On => settings.push_to_talk_on_sound,
        Cue::Off => settings.push_to_talk_off_sound,
    };
    on.then_some(cue)
}

impl MicGate {
    /// `source` holds `key` down, or lets go of it.
    fn hold(&mut self, key: HoldKey, source: HoldSource, down: bool) {
        let held = match key {
            HoldKey::Talk => &mut self.talk,
            HoldKey::Mute => &mut self.hush,
        };
        if down {
            *held |= source.bit();
        } else {
            *held &= !source.bit();
        }
    }

    /// transmit = not muted, not deafened (by the user or the server), push
    /// to mute not held and, under push to talk, the key held.
    fn transmit(&self) -> bool {
        !self.muted
            && !self.deafened
            && !self.server_muted
            && !self.server_deafened
            && self.hush == 0
            && (!self.push_to_talk || self.talk != 0)
    }

    /// Nothing we hear is played.
    fn silent(&self) -> bool {
        self.deafened || self.server_deafened
    }
}

/// Gate changes logged per call: enough to follow the first presses of a
/// call in "Copy logs" without filling the log.
const GATE_LOG_LINES: u32 = 24;

struct RemoteSource {
    identity: String,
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
}

impl crate::playout::PulledSource for PulledTrack {
    fn drain(&mut self, out: &mut Producer<f32>) -> usize {
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        let mut written = 0;
        while let std::task::Poll::Ready(Some(frame)) =
            futures_util::Stream::poll_next(std::pin::Pin::new(&mut self.stream), &mut cx)
        {
            let (db, wrote) = write_frame(&frame.data, out);
            written += wrote;
            self.peak_db = level_step(self.peak_db, db);
            self.level.store(self.peak_db.to_bits(), Ordering::Relaxed);
        }
        written
    }
}

/// Writes one decoded frame into a playout ring (dropping it when full);
/// returns its level in dBFS and how many samples went in.
fn write_frame(data: &[i16], tx: &mut Producer<f32>) -> (f32, usize) {
    let n = data.len();
    let energy: f32 = data.iter().map(|&s| (s as f32 / 32768.0).powi(2)).sum();
    let wrote = tx.write_chunk_uninit(n).map_or(0, |chunk| {
        chunk.fill_from_iter(data.iter().map(|&s| s as f32 / 32768.0))
    });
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
    /// Frame encryption as last reported and as shown, by identity (ours included).
    encryption: Mutex<HashMap<String, FrameState>>,
}

struct Inner {
    backend: Arc<dyn AudioBackend>,
    events: EventSink,
    settings: Mutex<VoiceSettings>,
    ns_options: NsOptions,
    audio: Mutex<Option<Arc<AudioRuntime>>>,
    /// The noise model the next audio runtime starts with, in its built
    /// state: built ahead ([`VoiceClient::prepare_noise_model`]) or the one
    /// the last runtime ran, kept for the rest of the session so a call or
    /// the mic test starts without building it (DPDFNet-2: about 0.5 s).
    /// Dropped when noise suppression is turned on or off.
    kept_model: Mutex<Option<Box<dyn NoiseSuppressor>>>,
    /// AGC2 as the last runtime left it, for the next (flux_audio::KeptGain):
    /// a call starts at the level the last one ended at. Dropped when gain
    /// control is turned off or on.
    kept_gain: Mutex<Option<KeptGain>>,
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
    /// What decides whether the microphone is sent. Taken before `audio`,
    /// `call`, a call's `mic` and `settings` when held with them.
    gate: Mutex<MicGate>,
    /// Gate changes logged this call (up to [`GATE_LOG_LINES`]).
    gate_logs: AtomicU32,
    gains: Mutex<HashMap<String, Arc<AtomicU32>>>,
    /// Why noise suppression is off although the settings have it on: its
    /// model could not load. Calls and the mic test go on without it, for
    /// the rest of the session or until the user turns it off and on again.
    noise_off: Mutex<Option<NoiseOff>>,
    /// Frame keys and the send index for the next or current call.
    e2ee: KeyStore,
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
    /// Counts changes of the model setting: a build asked for before the
    /// latest is not kept.
    generation: u64,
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
        let gate = MicGate {
            push_to_talk: config.settings.input_mode == InputMode::PushToTalk,
            ..MicGate::default()
        };
        let inner = Arc::new(Inner {
            backend: config.backend,
            events: config.events,
            settings: Mutex::new(config.settings),
            ns_options: config.ns_options,
            audio: Mutex::new(None),
            kept_model: Mutex::new(None),
            kept_gain: Mutex::new(None),
            prepare: Mutex::new(Prepare::default()),
            prepared: Condvar::new(),
            audio_lifecycle: Mutex::new(()),
            call: Mutex::new(None),
            op: tokio::sync::Mutex::new(()),
            mic_test: AtomicBool::new(false),
            gate: Mutex::new(gate),
            gate_logs: AtomicU32::new(0),
            gains: Mutex::new(HashMap::new()),
            noise_off: Mutex::new(None),
            e2ee: KeyStore::default(),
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

    pub fn settings(&self) -> VoiceSettings {
        self.inner.settings.lock().clone()
    }

    /// Builds the noise model the settings call for in the background, off
    /// the calling, UI and audio threads, and keeps it, so the next call or
    /// mic test starts without building it (DPDFNet-2: about 0.5 s); from
    /// then on turning noise suppression on builds it the same way. Returns
    /// at once. Nothing is built while a call or the mic test runs (the
    /// engine has its model and hands it back after) or when the model is
    /// built or being built already. A model that cannot load leaves noise
    /// suppression off for the session ([`VoiceEvent::Noise`]).
    ///
    /// The desktop app calls it once the web client has sent the user's
    /// settings, as it starts.
    pub fn prepare_noise_model(&self) {
        self.inner.prepare.lock().on = true;
        self.inner.prepare_model();
    }

    /// Applies a settings change, live if audio is running. Turning noise
    /// suppression on builds DPDFNet-2 first (up to a few hundred ms) and
    /// resolves once the engine has it; the crossfade follows. With no call
    /// or mic test running, it is built in the background instead when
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

    /// The user's mute. Unmuting sends the microphone only if nothing else
    /// holds it back: under push to talk, only while the key is held.
    pub fn set_muted(&self, muted: bool) {
        self.inner.update_gate("mute", |g| g.muted = muted);
    }

    pub fn set_deafened(&self, deafened: bool) {
        let inner = &self.inner;
        let (before, _) = inner.update_gate("deafen", |g| g.deafened = deafened);
        if before.deafened == deafened {
            return;
        }
        if let Some(call) = inner.call() {
            let local = call.room.local_participant();
            let metadata = serde_json::json!({ "deafened": deafened }).to_string();
            inner.rt.spawn(async move {
                if let Err(e) = local.set_metadata(metadata).await {
                    log::warn!("publishing deafen state failed: {e}");
                }
            });
        }
    }

    /// A hold key went down or up, as `source` saw it. Never waits on the
    /// network: the global hook's worker calls it for every press. When
    /// that opens or closes the microphone in a call, the push-to-talk
    /// sound for it plays (crate::cue), right away, in the engine's mix.
    pub fn set_hold(&self, key: HoldKey, source: HoldSource, down: bool) {
        let what = match (key, source) {
            (HoldKey::Talk, HoldSource::Shell) => "talk key (shell)",
            (HoldKey::Talk, HoldSource::Window) => "talk key (window)",
            (HoldKey::Mute, HoldSource::Shell) => "mute key (shell)",
            (HoldKey::Mute, HoldSource::Window) => "mute key (window)",
        };
        let (before, after) = self
            .inner
            .update_gate(what, |g| g.hold(key, source, down));
        let in_call = self.inner.call().is_some();
        let cue = hold_cue(&before, &after, in_call, &self.inner.settings.lock());
        if let (Some(cue), Some(audio)) = (cue, self.inner.audio()) {
            audio.play_cue(cue);
        }
    }

    /// Whether the microphone is sent now.
    pub fn transmitting(&self) -> bool {
        self.inner.gate.lock().transmit()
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
        self.blocking(move || inner.e2ee.install_key(&identity, index, key))
            .await;
        Ok(())
    }

    /// The call's group as of its latest epoch (every member's identity,
    /// ours included), or `None` while there is none: the call's MLS member
    /// is joining it, resetting, or has failed. Only members are played, from
    /// the moment this returns: anyone else in the LiveKit room (someone who
    /// left, back with an old token) is not, whatever keys they send with.
    /// Keys nobody in the group may use are overwritten with random bytes in
    /// the background: all 16 slots of anyone who isn't a member, and a
    /// member's keys older than the epoch before. Like the keys, it is kept
    /// for the next call until [`Self::leave`].
    pub fn set_e2ee_group(&self, group: Option<E2eeGroup>) {
        let (provider, overwrites) = self.inner.e2ee.lock().set_group(group.as_ref());
        if let Some(call) = self.inner.call() {
            // In the runtime, as the room's events are: a new source may start a task.
            let _rt = self.inner.rt.enter();
            self.inner.play_members(&call);
        }
        if !overwrites.is_empty() {
            let inner = self.inner.clone();
            // Not awaited: a PBKDF2 run per slot, and nobody is played meanwhile anyway.
            self.inner
                .rt
                .spawn_blocking(move || inner.e2ee.apply_all(&provider, overwrites));
        }
    }

    /// Our sender switches to the key at `index` (set it on `e2ee_execute`).
    /// Kept for every microphone published later in the call: republishing,
    /// LiveKit's own reconnects. Until it is set, nothing is sent.
    pub fn set_send_key_index(&self, index: u32) -> Result<(), VoiceError> {
        let send = self.inner.e2ee.lock().set_send_index(index)?;
        if let Some(call) = self.inner.call() {
            e2ee::apply_send_index(&call.room, send);
        }
        Ok(())
    }

    /// Our sender goes back to no key, as before the first `e2ee_execute`:
    /// nothing goes out until [`Self::set_send_key_index`] picks one again.
    /// For when the call's group resets, fails, or is joined anew: the others
    /// move on to keys this client doesn't have yet, and the old one may be
    /// known to someone who left.
    pub fn clear_send_key(&self) {
        let send = self.inner.e2ee.lock().clear_send_index();
        if let Some(call) = self.inner.call() {
            e2ee::apply_send_index(&call.room, send);
        }
    }

    /// The channel bitrate changed: republishes the microphone with the new
    /// Opus ceiling (LiveKit offers no way to change it in place).
    pub async fn set_bitrate(&self, bitrate: u32) -> Result<(), VoiceError> {
        let inner = self.inner.clone();
        self.run(async move { inner.republish(Some(bitrate)).await })
            .await
    }

    /// The mic test: hear the processed microphone (works in and out of calls).
    pub async fn set_mic_test(&self, on: bool) -> Result<(), VoiceError> {
        let inner = self.inner.clone();
        self.blocking(move || inner.set_mic_test(on)).await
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
/// (src/lib/e2ee/livekit-keys.ts), so both derive the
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

/// What the server's permissions say of us: muted (we may not publish) and
/// deafened (we may not subscribe either). A moderator sets them (and they
/// are in the token of a member still muted or deafened from before), and
/// the SFU enforces them whatever this client does; the gate follows them so
/// the UI says so and nothing is captured for nobody. No permissions yet:
/// neither. Takes `(can_publish, can_subscribe)`: LiveKit doesn't export
/// the permission's type.
fn server_state(allowed: Option<(bool, bool)>) -> (bool, bool) {
    allowed.map_or((false, false), |(publish, subscribe)| (!publish, !subscribe))
}

/// Identities that only watch: the screen room's viewers (`<userId>-viewer`)
/// and stream publishers (`<userId>-stream`), should one ever be in the voice
/// room. Not a participant whose permissions say it may not publish: that is
/// someone a moderator muted, who is still in the call.
fn is_watcher(identity: &str) -> bool {
    identity.ends_with("-viewer") || identity.ends_with("-stream")
}

fn is_deafened(metadata: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(metadata)
        .ok()
        .and_then(|v| v.get("deafened").and_then(|d| d.as_bool()))
        .unwrap_or(false)
}

/// Whether someone else's microphone is live here: subscribed and not muted,
/// so what comes on it is theirs to decrypt. Muted (or unpublished) it
/// carries nothing of theirs: only the server's own silence as they go quiet
/// (e2ee::UNREADABLE_AFTER).
fn mic_live(room: &Room, identity: &str) -> bool {
    room.remote_participants()
        .get(&ParticipantIdentity(identity.to_string()))
        .is_some_and(|p| {
            p.track_publications().values().any(|t| {
                t.source() == TrackSource::Microphone && t.is_subscribed() && !t.is_muted()
            })
        })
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

    /// Changes what decides the microphone (`what` names the change in the
    /// log) and applies the result wherever it acts. Applied under the
    /// gate's lock, so two changes from different threads (the hook's
    /// worker, a UI command) land in the order they took it and the last one
    /// always wins. Returns the gate before and after.
    fn update_gate(&self, what: &str, change: impl FnOnce(&mut MicGate)) -> (MicGate, MicGate) {
        let (before, after) = {
            let mut gate = self.gate.lock();
            let before = *gate;
            change(&mut gate);
            let after = *gate;
            self.apply_gate(&after);
            (before, after)
        };
        if before != after {
            self.log_gate(what, &after);
            if before.transmit() != after.transmit()
                || before.server_muted != after.server_muted
                || before.server_deafened != after.server_deafened
            {
                self.say_gate(&after);
            }
            if let Some(call) = self.call() {
                self.emit_participants(&call);
            }
        }
        (before, after)
    }

    /// Applies the gate as it is now (a call or a new track came in since it
    /// last changed) and tells the UI.
    fn reapply_gate(&self) {
        let gate = {
            let gate = self.gate.lock();
            self.apply_gate(&gate);
            *gate
        };
        self.say_gate(&gate);
    }

    /// Where the gate acts: the capture sends silence unless the microphone
    /// is sent, the playout is silent while deafened, and the LiveKit track
    /// is muted whenever the microphone isn't sent, so the SFU forwards
    /// nothing and the others see it. Called with the gate locked.
    fn apply_gate(&self, gate: &MicGate) {
        let on = gate.transmit();
        if let Some(a) = self.audio() {
            a.set_transmit(on);
            a.set_deafened(gate.silent());
        }
        if let Some(call) = self.call() {
            let track = call.mic.lock().clone();
            if track.is_muted() == on {
                // LiveKit signals the mute from a Tokio task; callers (UI
                // commands, the global key hook's worker) need not be on a
                // runtime.
                let _rt = self.rt.enter();
                if on {
                    track.unmute();
                } else {
                    track.mute();
                }
            }
        }
    }

    fn say_gate(&self, gate: &MicGate) {
        self.emit(VoiceEvent::Mic {
            transmitting: gate.transmit(),
            server_muted: gate.server_muted,
            server_deafened: gate.server_deafened,
        });
    }

    /// The first changes of each call, for "Copy logs": enough to see where
    /// a press stopped, never a line per press for a whole evening.
    fn log_gate(&self, what: &str, g: &MicGate) {
        let n = self.gate_logs.fetch_add(1, Ordering::Relaxed);
        if n >= GATE_LOG_LINES {
            return;
        }
        log::info!(
            "microphone {} after {what}: muted {}, deafened {}, server muted {}, server deafened {}, push to talk {}, talk key {:02b}, mute key {:02b}{}",
            if g.transmit() { "sent" } else { "not sent" },
            g.muted,
            g.deafened,
            g.server_muted,
            g.server_deafened,
            g.push_to_talk,
            g.talk,
            g.hush,
            if n + 1 == GATE_LOG_LINES { " (no more this call)" } else { "" },
        );
    }

    fn gain_for(&self, identity: &str) -> Arc<AtomicU32> {
        self.gains
            .lock()
            .entry(identity.to_string())
            .or_insert_with(|| Arc::new(AtomicU32::new(1f32.to_bits())))
            .clone()
    }

    /// Plays the microphones of the group's members that are subscribed and
    /// encrypted, and stops anyone else's (the group changed).
    fn play_members(&self, call: &Arc<Call>) {
        if call.closing.load(Ordering::Relaxed) {
            return;
        }
        let stop: Vec<TrackSid> = {
            let keys = self.e2ee.lock();
            call.remote
                .lock()
                .iter()
                .filter(|(_, r)| !keys.plays(&r.identity))
                .map(|(sid, _)| sid.clone())
                .collect()
        };
        for sid in &stop {
            log::info!("no longer in the call's group: not playing {sid:?}");
            self.remove_remote(call, sid);
        }
        for participant in call.room.remote_participants().into_values() {
            let identity = participant.identity();
            if !self.e2ee.lock().plays(&identity.0) {
                continue;
            }
            for (sid, publication) in participant.track_publications() {
                let Some(RemoteTrack::Audio(track)) = publication.track() else {
                    continue;
                };
                let encryption = publication.encryption_type();
                if call.remote.lock().contains_key(&sid)
                    || !remote_audio_encrypted(&call.room, &identity, &sid, encryption)
                {
                    continue;
                }
                self.add_remote(call, track, publication, participant.clone());
            }
        }
        self.emit_participants(call);
    }

    /// Feeds the microphone to LiveKit only while its publication (the room's only one) is
    /// encrypted; otherwise nothing is sent and the UI hears why. Returns whether it is fed.
    fn secure_mic(&self, call: &Call) -> bool {
        let send_index = self.e2ee.lock().send_index();
        let encrypted = e2ee::local_encrypted(&call.room, send_index);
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

    /// Records a participant's frame encryption state as reported, and tells
    /// the UI what to show of it if that changed ([`FrameState`]).
    fn set_encryption(&self, call: &Call, identity: &str, is_local: bool, state: EncryptionState) {
        {
            let mut states = call.encryption.lock();
            match states.get_mut(identity) {
                Some(s) if s.reported() == state => return,
                Some(s) => s.report(state),
                None => {
                    states.insert(identity.to_string(), FrameState::new(state, is_local));
                }
            }
        }
        log::info!("frame encryption for {identity}: {state:?}");
        self.judge_encryption(call, identity);
    }

    /// Tells the UI what to show of `identity`'s frame encryption, if that
    /// changed: someone else's failure only once it has lasted with their
    /// microphone live ([`e2ee::UNREADABLE_AFTER`]).
    fn judge_encryption(&self, call: &Call, identity: &str) {
        let live = mic_live(&call.room, identity);
        let shown = call
            .encryption
            .lock()
            .get_mut(identity)
            .and_then(|s| Some((s.judge(live, Instant::now())?, s.is_local())));
        let Some((state, is_local)) = shown else {
            return;
        };
        if !matches!(state, EncryptionState::Ok | EncryptionState::New) {
            log::warn!("frame encryption for {identity} shown: {state:?}");
        }
        self.emit(VoiceEvent::Encryption {
            identity: identity.to_string(),
            is_local,
            state,
        });
    }

    /// Judges again every failure the UI hasn't been shown, as it lasts (and
    /// should a mute or an unmute have come and gone unseen).
    fn judge_pending(&self, call: &Call) {
        let pending: Vec<String> = call
            .encryption
            .lock()
            .iter()
            .filter(|(_, s)| s.pending())
            .map(|(id, _)| id.clone())
            .collect();
        for identity in pending {
            self.judge_encryption(call, &identity);
        }
    }

    /// `identity`'s microphone, or `identity`, is gone from the room: what
    /// its frame cryptor said is forgotten, and a problem the UI was shown
    /// with it taken back.
    fn forget_encryption(&self, call: &Call, identity: &str) {
        let gone = call
            .encryption
            .lock()
            .remove(identity)
            .and_then(|s| s.gone());
        if let Some(state) = gone {
            log::info!("frame encryption for {identity}: gone");
            self.emit(VoiceEvent::Encryption {
                identity: identity.to_string(),
                is_local: false,
                state,
            });
        }
    }

    /// libwebrtc stops trying a participant's keys after repeated decryption
    /// failures, until one of them is set again. Their latest key goes in
    /// again (once a second while they fail), so when their sender moves to
    /// a key that matches (a new epoch, a reset) they are heard again.
    fn rearm_failed(self: &Arc<Self>, call: &Call) {
        let failed: Vec<String> = call
            .encryption
            .lock()
            .iter()
            .filter(|(id, s)| {
                s.reported() == EncryptionState::DecryptionFailed && **id != call.identity
            })
            .map(|(id, _)| id.clone())
            .collect();
        for identity in failed {
            // Only a member's: someone who left has no key to be re-armed with.
            let Some((index, key)) = self.e2ee.lock().rearm(&identity) else {
                continue;
            };
            let inner = self.clone();
            self.rt
                .spawn_blocking(move || inner.e2ee.install_key(&identity, index, key));
        }
    }

    /// The model to run: the settings', or none while noise suppression
    /// could not run this session.
    fn effective_model(&self, settings: &VoiceSettings) -> NsModel {
        if self.noise_off.lock().is_some() {
            NsModel::Off
        } else {
            settings.model()
        }
    }

    /// Marks noise suppression off for `reason`; false when it already was.
    /// [`Self::say_noise_off`] tells the UI.
    fn mark_noise_off(&self, reason: NoiseOff) -> bool {
        let mut off = self.noise_off.lock();
        let first = off.is_none();
        if first {
            *off = Some(reason);
        }
        first
    }

    fn say_noise_off(&self, reason: NoiseOff) {
        log::warn!("noise suppression is off for this session: {reason:?}");
        self.emit(VoiceEvent::Noise { off: Some(reason) });
    }

    /// Turning noise suppression off or on again starts over: a reason it
    /// was off for no longer holds.
    fn clear_noise_off(&self) {
        if self.noise_off.lock().take().is_some() {
            self.emit(VoiceEvent::Noise { off: None });
        }
    }

    /// Builds the model `config` runs. When DPDFNet-2 cannot be built,
    /// noise suppression is off for the session (said once) and the call or
    /// mic test goes on without it.
    fn build_or_off(&self, config: &AudioConfig) -> Box<dyn NoiseSuppressor> {
        build_noise_model(config).unwrap_or_else(|_| {
            if self.mark_noise_off(NoiseOff::Unavailable) {
                self.say_noise_off(NoiseOff::Unavailable);
            }
            Box::new(Passthrough)
        })
    }

    /// What an audio runtime started now runs with.
    fn audio_config(&self) -> AudioConfig {
        let s = self.settings.lock().clone();
        AudioConfig {
            noise_model: self.effective_model(&s),
            ns_options: self.ns_options.clone(),
            vad: s.vad(),
            voice_gating: s.gating(),
            input_device: s.input_device,
            output_device: s.output_device,
            echo_cancellation: s.echo_cancellation,
            auto_gain: s.auto_gain_control,
            mic_gain: s.mic_volume,
            master_volume: s.speaker_volume,
        }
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
        // one this runtime runs; otherwise it is built now.
        let kept = self
            .kept_model
            .lock()
            .take()
            .filter(|m| m.model() == config.noise_model);
        let ns = match kept {
            Some(ns) => ns,
            None => self.build_or_off(&config),
        };
        let weak = Arc::downgrade(self);
        let notify: DeviceNotify = Arc::new(move |devices, status| {
            if let Some(me) = weak.upgrade() {
                me.emit(VoiceEvent::Devices {
                    devices,
                    status: Box::new(status),
                });
            }
        });
        let gain = self.kept_gain.lock().take();
        let rt = AudioRuntime::start(self.backend.clone(), &config, notify, ns, gain)?;
        {
            // Under the gate's lock: a change made while the runtime started
            // either reaches it here or, once it is stored, by itself.
            let gate = self.gate.lock();
            rt.set_transmit(gate.transmit());
            rt.set_deafened(gate.silent());
            *self.audio.lock() = Some(rt.clone());
        }
        self.ticker_wake.notify_one();
        Ok(rt)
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
                let (model, gain) = rt.shutdown();
                *self.kept_gain.lock() = gain;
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

    /// Drops the kept model (the next runtime runs another one), and a build
    /// of it under way is not kept either; with
    /// [`VoiceClient::prepare_noise_model`] on, builds the one the settings
    /// call for now.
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
                .is_some_and(|m| m.model() == config.noise_model)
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
                let built = build_noise_model(&config).ok();
                if built.is_some() {
                    log::info!(
                        "voice engine: {model} built ahead in {} ms",
                        t.elapsed().as_millis()
                    );
                }
                match me.upgrade() {
                    Some(me) => me.prepared_model(generation, model, built),
                    None => drop(built),
                }
            });
        if let Err(e) = spawned {
            log::warn!("cannot start building {model} ahead: {e}");
            self.prepared_model(generation, model, None);
        }
    }

    /// A build ahead of `model` ended: keeps it if the settings still call
    /// for it, wakes a runtime start waiting for it, and builds again when
    /// they changed meanwhile. When it could not be built, noise
    /// suppression is off for the session (said once), so the runtime
    /// start that waited for it goes on without it.
    fn prepared_model(
        self: &Arc<Self>,
        generation: u64,
        model: NsModel,
        built: Option<Box<dyn NoiseSuppressor>>,
    ) {
        let (stale, unused, said_off) = {
            let mut p = self.prepare.lock();
            p.building = None;
            let stale = p.generation != generation;
            let said_off = !stale
                && built.is_none()
                && model != NsModel::Off
                && self.mark_noise_off(NoiseOff::Unavailable);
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
            (stale, unused, said_off)
        };
        drop(unused);
        if said_off {
            self.say_noise_off(NoiseOff::Unavailable);
        }
        if stale || said_off {
            self.prepare_model();
        }
    }

    fn configure(self: &Arc<Self>, patch: SettingsPatch) -> Result<VoiceSettings, VoiceError> {
        let (before, after) = {
            let mut s = self.settings.lock();
            let before = s.clone();
            s.apply(patch);
            (before, s.clone())
        };
        let model_before = self.effective_model(&before);
        if after.noise_suppression != before.noise_suppression {
            self.clear_noise_off();
        }
        if after.auto_gain_control != before.auto_gain_control {
            // Turned off or on: the next runtime starts a fresh gain control.
            self.kept_gain.lock().take();
        }
        let model_after = self.effective_model(&after);
        if model_after != model_before {
            // The next runtime runs another model (built now, ahead of it,
            // when no runtime runs and that was asked for).
            self.forget_model();
        }
        if after.input_mode != before.input_mode {
            // Read again under the gate's lock, so of two quick switches the
            // last one wins. A key held across the switch counts again only
            // once it is pressed again: turning push to talk on closes the
            // microphone until the key goes down.
            self.update_gate("input mode", |g| {
                g.push_to_talk = self.settings.lock().input_mode == InputMode::PushToTalk;
                g.talk = 0;
            });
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
        if after.gating() != before.gating() {
            audio.set_voice_gating(after.gating());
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
            // On: DPDFNet-2, built here (up to a few hundred ms); if it
            // cannot be, it stays off and says so. Off: nothing to build.
            let config = AudioConfig {
                noise_model: model_after,
                ..self.audio_config()
            };
            let ns = self.build_or_off(&config);
            if ns.model() != model_after {
                return Ok(after);
            }
            if let Err(e) = audio.set_noise_model(ns) {
                self.settings.lock().noise_suppression = before.noise_suppression;
                return Err(e);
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

    async fn join(self: &Arc<Self>, req: JoinRequest) -> Result<JoinInfo, VoiceError> {
        let _op = self.op.lock().await;
        let previous = self.call.lock().take();
        if let Some(call) = previous {
            self.close_call(&call, None).await;
        }
        self.gate_logs.store(0, Ordering::Relaxed);
        // A key held in an earlier call counts again only once pressed
        // again in this one.
        self.update_gate("join", |g| {
            g.muted = req.muted;
            g.deafened = req.deafened;
            g.server_muted = false;
            g.server_deafened = false;
            g.talk = 0;
            g.hush = 0;
        });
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
        if let Err(e) = e2ee::check_identity(&room, &req.expected_identity) {
            log::error!("{e}; leaving");
            let _ = room.close().await;
            return Err(self.join_failed(e).await);
        }
        let audio = self.audio().ok_or(VoiceError::NotRunning)?;
        let (server_muted, server_deafened) =
            server_state(room.local_participant().permission().map(|p| (p.can_publish, p.can_subscribe)));
        self.update_gate("the server's permissions", |g| {
            g.server_muted = server_muted;
            g.server_deafened = server_deafened;
        });

        let source = NativeAudioSource::new(source_options(), RATE, 1, 0);
        let mic = LocalAudioTrack::create_audio_track(
            "microphone",
            RtcAudioSource::Native(source.clone()),
        );
        {
            let gate = self.gate.lock();
            if !gate.transmit() {
                mic.mute();
            }
            audio.set_transmit(gate.transmit());
            audio.set_deafened(gate.silent());
        }
        // The microphone feeds the source only once its publication is known
        // to be encrypted.
        audio.set_publisher(None);
        let local = room.local_participant();
        let dtx = req.dtx || self.settings.lock().gating();
        // Muted by a moderator: in the call, listening, publishing nothing
        // until the server allows it again (`restore_mic`).
        let publication = if server_muted {
            log::info!("joined muted by the server: not publishing the microphone");
            None
        } else {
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
            if e2ee::local_encrypted(&room, self.e2ee.lock().send_index()) != Some(true) {
                let _ = room.close().await;
                let e =
                    VoiceError::E2ee("the server did not take an encrypted microphone".into());
                return Err(self.join_failed(e).await);
            }
            audio.set_publisher(Some(source.clone()));
            Some(publication)
        };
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
            publication: Mutex::new(publication),
            bitrate: AtomicU32::new(req.bitrate),
            dtx: req.dtx,
            published_dtx: AtomicBool::new(dtx),
            remote: Mutex::new(HashMap::new()),
            last_participants: Mutex::new(Vec::new()),
            events_task: Mutex::new(None),
            closing: AtomicBool::new(false),
            state: Mutex::new(ConnectionState::Connected),
            encryption: Mutex::new(HashMap::new()),
        });
        *self.call.lock() = Some(call.clone());
        // A gate change made while joining reached the capture but not this
        // track; and the UI hears where the gate stands as the call starts.
        self.reapply_gate();
        // A send index set while the call was being stored.
        e2ee::apply_send_index(&call.room, self.e2ee.lock().send_index());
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
        self.release_holds();
        let me = self.clone();
        let _ = self.rt.spawn_blocking(move || me.release_audio()).await;
    }

    /// Lets go of every hold key: none carries over to the next call.
    fn release_holds(&self) {
        self.update_gate("leave", |g| {
            g.talk = 0;
            g.hush = 0;
        });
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
            self.release_holds();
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
                a.playout.remove_source(r.source_id);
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

    /// Publishes the microphone again when its bitrate or its DTX (on
    /// with gating) has to change: both are fixed at publish time. The
    /// source, and so the audio, carries on.
    async fn republish(self: &Arc<Self>, bitrate: Option<u32>) -> Result<(), VoiceError> {
        let _op = self.op.lock().await;
        let Some(call) = self.call() else {
            return Ok(());
        };
        if call.publication.lock().is_none() {
            // Muted by the server: published again, with these, once allowed.
            if let Some(bitrate) = bitrate {
                call.bitrate.store(bitrate, Ordering::Relaxed);
            }
            let dtx = call.dtx || self.settings.lock().gating();
            call.published_dtx.store(dtx, Ordering::Relaxed);
            return Ok(());
        }
        let dtx = call.dtx || self.settings.lock().gating();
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

    /// The server changed what we may do. Muted: the SFU has stopped taking
    /// the microphone (and takes the track down), and the gate holds it back
    /// too. Unmuted again: the microphone is published again. Undeafened:
    /// everyone's audio is subscribed to again.
    fn on_server_permission(
        self: &Arc<Self>,
        call: &Arc<Call>,
        allowed: Option<(bool, bool)>,
    ) {
        let (muted, deafened) = server_state(allowed);
        let (before, _) = self.update_gate("the server's permissions", |g| {
            g.server_muted = muted;
            g.server_deafened = deafened;
        });
        log::info!("the server's permissions: muted {muted}, deafened {deafened}");
        if before.server_muted && !muted {
            let me = self.clone();
            self.rt.spawn(async move {
                if let Err(e) = me.restore_mic().await {
                    log::warn!("publishing the microphone again failed: {e}");
                }
            });
        }
        if before.server_deafened && !deafened {
            for p in call.room.remote_participants().into_values() {
                for publication in p.track_publications().into_values() {
                    if publication.kind() == TrackKind::Audio && !publication.is_subscribed() {
                        publication.set_subscribed(true);
                    }
                }
            }
        }
    }

    /// Publishes the microphone again after the server allowed it, unless it
    /// is published already.
    async fn restore_mic(self: &Arc<Self>) -> Result<(), VoiceError> {
        let _op = self.op.lock().await;
        let Some(call) = self.call() else {
            return Ok(());
        };
        if call.publication.lock().is_some() || self.gate.lock().server_muted {
            return Ok(());
        }
        if let Some(a) = self.audio() {
            a.set_publisher(None);
        }
        let bitrate = call.bitrate.load(Ordering::Relaxed);
        let dtx = call.published_dtx.load(Ordering::Relaxed);
        let published = self.publish_again(&call, bitrate, dtx).await;
        let secure = self.secure_mic(&call);
        published?;
        if !secure {
            return Err(VoiceError::E2ee(
                "the server did not take an encrypted microphone".into(),
            ));
        }
        log::info!("the microphone is published again");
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
        if !self.gate.lock().transmit() {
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
        // A gate change made while publishing reached the old track only.
        self.reapply_gate();
        Ok(())
    }

    fn participants(&self, call: &Call) -> Vec<Participant> {
        let gate = *self.gate.lock();
        let mut list = vec![Participant {
            identity: call.identity.clone(),
            name: call.name.clone(),
            is_local: true,
            muted: gate.muted || gate.server_muted,
            deafened: gate.silent(),
        }];
        let mut remote: Vec<Participant> = call
            .room
            .remote_participants()
            .into_values()
            .filter(|p| !is_watcher(&p.identity().0))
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
        let (source_id, task) = if audio.pulls_remote {
            let stream = NativeAudioStream::new(track.rtc_track(), RATE as i32, 1);
            let source = PulledTrack {
                stream,
                level: level.clone(),
                peak_db: -150.0,
            };
            let id = audio
                .playout
                .add_pulled_source(self.gain_for(&identity), Box::new(source));
            (id, None)
        } else {
            let (id, tx) = audio
                .playout
                .add_source(SourceKind::Remote, self.gain_for(&identity));
            let task = self.rt.spawn(receive(track, tx, level.clone()));
            (id, Some(task))
        };
        let old = call.remote.lock().insert(
            publication.sid(),
            RemoteSource {
                identity,
                source_id,
                level,
                task,
            },
        );
        if let Some(old) = old {
            if let Some(t) = old.task {
                t.abort();
            }
            audio.playout.remove_source(old.source_id);
        }
    }

    fn remove_remote(&self, call: &Call, sid: &TrackSid) {
        if let Some(r) = call.remote.lock().remove(sid) {
            if let Some(t) = r.task {
                t.abort();
            }
            if let Some(a) = self.audio() {
                a.playout.remove_source(r.source_id);
            }
        }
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
            model: self
                .effective_model(&self.settings.lock().clone())
                .id()
                .to_string(),
            noise_off: *self.noise_off.lock(),
            ..VoiceStats::default()
        };
        if let Some(call) = &call {
            s.remote_tracks = call.remote.lock().len() as u32;
        }
        let Some(a) = audio else {
            return s;
        };
        let e = a.engine_stats.snapshot();
        s.input_dbfs = e.input_dbfs;
        s.processed_dbfs = e.output_dbfs;
        s.speech_probability = e.speech_probability;
        s.model = e.model.id().to_string();
        s.switching = e.switching;
        s.capture_latency_ms = e.latency_samples as f32 / 48.0;
        s.echo = EchoStats {
            erle_db: e.echo.erle_db,
            delay_ms: e.echo.delay_ms,
        };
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
        s.limiter_blocks = p.limited_blocks.load(Ordering::Relaxed);
        s.gate_open = c.gate_open.load(Ordering::Relaxed);
        s.gate_openings = c.gate_openings.load(Ordering::Relaxed);
        s.transmitting = c.transmit.load(Ordering::Relaxed);
        s.devices = a.status.lock().clone();
        s
    }
}

/// Decodes one remote track into its playout ring and tracks its level,
/// when libwebrtc's own 10 ms timer drives remote audio (another client in
/// the process holds the device clock).
async fn receive(track: RemoteAudioTrack, mut tx: Producer<f32>, level: Arc<AtomicU32>) {
    let mut stream = NativeAudioStream::new(track.rtc_track(), RATE as i32, 1);
    let mut peak_db = -150.0f32;
    while let Some(frame) = stream.next().await {
        let (db, _) = write_frame(&frame.data, &mut tx);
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
        // A reconnect (or any update from the server) may have given us another identity: the
        // call ends rather than go on as someone else.
        if let Err(e) = e2ee::check_identity(&call.room, &call.identity) {
            log::error!("{e}; ending the call");
            let (inner2, call2) = (inner.clone(), call.clone());
            inner
                .rt
                .spawn(async move { inner2.on_disconnected(call2, e.to_string()).await });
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
                    // Only a member of the call's group is played; someone else (who left,
                    // back with an old token) never is. A member whose group update comes
                    // later is picked up then (`play_members`).
                    if inner.e2ee.lock().plays(&identity.0) {
                        inner.add_remote(&call, track, publication, participant);
                    } else {
                        log::warn!("{identity} is not in the call's group; not playing them");
                    }
                } else {
                    // Fail closed: an unencrypted microphone is not played.
                    log::warn!(
                        "{identity} published audio without encryption ({encryption:?}); not playing it"
                    );
                    inner.set_encryption(&call, &identity.0, false, EncryptionState::Unencrypted);
                }
                inner.judge_encryption(&call, &identity.0);
                inner.emit_participants(&call);
            }
            RoomEvent::TrackUnsubscribed {
                publication,
                participant,
                ..
            } => {
                inner.remove_remote(&call, &publication.sid());
                // Unless it is an old track going after its replacement came (a reconnect).
                let replaced = participant.track_publications().values().any(|t| {
                    t.sid() != publication.sid()
                        && t.source() == TrackSource::Microphone
                        && t.is_subscribed()
                });
                if !replaced {
                    inner.forget_encryption(&call, &participant.identity().0);
                }
                inner.emit_participants(&call);
            }
            RoomEvent::ParticipantDisconnected(participant) => {
                inner.forget_encryption(&call, &participant.identity().0);
                inner.emit_participants(&call);
            }
            // Whether what comes on their microphone is theirs to decrypt.
            RoomEvent::TrackMuted {
                participant: livekit::prelude::Participant::Remote(participant),
                ..
            }
            | RoomEvent::TrackUnmuted {
                participant: livekit::prelude::Participant::Remote(participant),
                ..
            } => {
                inner.judge_encryption(&call, &participant.identity().0);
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
            RoomEvent::LocalTrackUnpublished { publication, .. } => {
                if let Some(a) = inner.audio() {
                    a.set_publisher(None);
                }
                // The server took it down (a moderator muted us): there is
                // nothing to unpublish when it is allowed again.
                let mut current = call.publication.lock();
                if current.as_ref().is_some_and(|p| p.sid() == publication.sid()) {
                    *current = None;
                }
            }
            RoomEvent::ParticipantPermissionChanged {
                participant: livekit::prelude::Participant::Local(_),
                permission,
            } => {
                let allowed = permission.as_ref().map(|p| (p.can_publish, p.can_subscribe));
                inner.on_server_permission(&call, allowed);
                inner.emit_participants(&call);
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
/// in calls); in calls, frames that fail to decrypt re-armed (1 Hz) and
/// judged as they go on failing (4 Hz). While neither a call nor the mic test
/// runs there is nothing to watch: after a last tick (which reports that
/// nobody speaks any more) it sleeps until the audio runtime starts again.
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
                // What the capture actually sends: never while muted, held
                // back by push to talk or by the server.
                let speaking = audio.capture.transmit.load(Ordering::Relaxed)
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
            if n.is_multiple_of(5) {
                inner.judge_pending(call);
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
    use std::sync::atomic::AtomicU64;

    use super::*;
    use crate::sim::SimBackend;

    /// Stands for DPDFNet-2 and counts the frames it processes; with
    /// `frame_ms`, takes that long over each (a computer too slow for it).
    struct Stand {
        frames: Arc<AtomicU64>,
        frame_ms: u64,
    }

    impl NoiseSuppressor for Stand {
        fn model(&self) -> NsModel {
            NsModel::DpdfNet2
        }
        fn latency_samples(&self) -> usize {
            0
        }
        fn process_frame(&mut self, _frame: &mut flux_audio::frame::Frame) {
            self.frames.fetch_add(1, Ordering::Relaxed);
            if self.frame_ms > 0 {
                std::thread::sleep(Duration::from_millis(self.frame_ms));
            }
        }
    }

    fn counting(frames: &Arc<AtomicU64>) -> Box<dyn NoiseSuppressor> {
        Box::new(Stand {
            frames: frames.clone(),
            frame_ms: 0,
        })
    }

    /// Whether DPDFNet-2's weights are here (`$FLUX_AUDIO_MODELS_DIR`).
    fn weights() -> bool {
        NsModel::DpdfNet2.is_available(&NsOptions::default())
    }

    fn client_with(
        noise_suppression: bool,
        ns_options: NsOptions,
        events: EventSink,
    ) -> VoiceClient {
        VoiceClient::new(ClientConfig {
            backend: Arc::new(SimBackend),
            settings: VoiceSettings {
                noise_suppression,
                ..VoiceSettings::default()
            },
            ns_options,
            events,
        })
        .unwrap()
    }

    fn quiet() -> EventSink {
        Arc::new(|_| {})
    }

    /// The noise events, in order.
    fn noise_events() -> (EventSink, Arc<Mutex<Vec<Option<NoiseOff>>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink: EventSink = {
            let seen = seen.clone();
            Arc::new(move |e| {
                if let VoiceEvent::Noise { off } = e {
                    seen.lock().push(off);
                }
            })
        };
        (sink, seen)
    }

    fn noise_suppression(on: bool) -> SettingsPatch {
        SettingsPatch {
            noise_suppression: Some(on),
            ..Default::default()
        }
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    fn kept(c: &VoiceClient) -> Option<NsModel> {
        c.inner.kept_model.lock().as_ref().map(|m| m.model())
    }

    fn wait_until(what: &str, done: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !done() {
            assert!(Instant::now() < deadline, "never happened: {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// A LiveKit server of the test's own (`livekit-server` on PATH, or `LIVEKIT_SERVER`), on
    /// ports nothing else uses, stopped and its files gone when dropped.
    struct LiveKit {
        child: std::process::Child,
        dir: std::path::PathBuf,
        url: String,
        /// One real room at a time: they measure audio and timing, and fight over the CPU.
        _serial: std::sync::MutexGuard<'static, ()>,
    }

    const LK_KEY: &str = "flux-voice-test";
    const LK_SECRET: &str = "flux-voice-test-secret-at-least-32-characters";

    impl LiveKit {
        fn start() -> Self {
            static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let free = || {
                std::net::TcpListener::bind("127.0.0.1:0")
                    .unwrap()
                    .local_addr()
                    .unwrap()
                    .port()
            };
            let (port, tcp) = (free(), free());
            let udp = 54_000 + (std::process::id() % 1_000) as u16 * 2;
            let dir = std::env::temp_dir().join(format!("flux-voice-livekit-{port}"));
            std::fs::create_dir_all(&dir).unwrap();
            let config = dir.join("livekit.yaml");
            std::fs::write(
                &config,
                format!(
                    "port: {port}\nkeys:\n  {LK_KEY}: {LK_SECRET}\nrtc:\n  port_range_start: {udp}\n  port_range_end: {}\n  tcp_port: {tcp}\n  node_ip: 127.0.0.1\n  use_external_ip: false\nroom:\n  auto_create: true\nlogging:\n  level: warn\n",
                    udp + 40
                ),
            )
            .unwrap();
            let binary = std::env::var("LIVEKIT_SERVER").unwrap_or_else(|_| "livekit-server".into());
            let child = std::process::Command::new(binary)
                .arg("--config")
                .arg(&config)
                .args(["--bind", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("livekit-server on PATH");
            let lk = Self {
                _serial: serial,
                child,
                dir,
                url: format!("ws://127.0.0.1:{port}"),
            };
            wait_until("LiveKit listens", || {
                std::net::TcpStream::connect(("127.0.0.1", port)).is_ok()
            });
            lk
        }

        /// A token for `identity` in `room`, as flux-server signs them (HS256).
        fn token(&self, identity: &str, room: &str) -> String {
            use base64::engine::general_purpose::URL_SAFE_NO_PAD;
            use base64::Engine;
            use hmac::Mac;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs();
            let claims = serde_json::json!({
                "iss": LK_KEY, "sub": identity, "name": identity, "nbf": now - 5, "exp": now + 600,
                "video": { "room": room, "roomJoin": true, "canPublish": true, "canSubscribe": true },
            });
            let body = format!(
                "{}.{}",
                URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#),
                URL_SAFE_NO_PAD.encode(claims.to_string())
            );
            let mut mac = hmac::Hmac::<sha2::Sha256>::new_from_slice(LK_SECRET.as_bytes()).unwrap();
            mac.update(body.as_bytes());
            format!("{body}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
        }

        /// A join of the lounge with a token for `identity`, by a client signed in as `expected`.
        fn join(&self, identity: &str, expected: &str) -> JoinRequest {
            JoinRequest {
                url: self.url.clone(),
                token: self.token(identity, "lounge"),
                expected_identity: expected.into(),
                bitrate: 32_000,
                dtx: false,
                muted: false,
                deafened: false,
                volumes: HashMap::new(),
            }
        }
    }


    impl Drop for LiveKit {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// Whose microphones `c` plays now, sorted.
    fn playing(c: &VoiceClient) -> Vec<String> {
        let mut who: Vec<String> = c
            .inner
            .call()
            .map(|call| call.remote.lock().values().map(|r| r.identity.clone()).collect())
            .unwrap_or_default();
        who.sort();
        who
    }

    fn group(epoch: u64, members: &[&str]) -> Option<E2eeGroup> {
        Some(E2eeGroup {
            epoch,
            members: members.iter().map(|m| m.to_string()).collect(),
            live_epochs: vec![epoch],
        })
    }

    #[test]
    #[ignore = "runs a LiveKit server: needs livekit-server on PATH (cargo test -p flux-voice -- --ignored)"]
    fn only_the_calls_group_is_played_in_a_real_room() {
        let lk = LiveKit::start();
        let rt = runtime();
        let clients: Vec<VoiceClient> = (0..3).map(|_| client_with(false, NsOptions::default(), quiet())).collect();
        for (client, who) in clients.iter().zip(["me", "bob", "eve"]) {
            rt.block_on(client.join(lk.join(who, who))).expect("joined");
        }
        let me = &clients[0];
        // In the room, encrypted, subscribed, and no group yet: nobody is played.
        wait_until("both microphones arrive", || {
            me.inner.call().is_some_and(|call| call.room.remote_participants().len() == 2)
        });
        std::thread::sleep(Duration::from_millis(500));
        assert!(playing(me).is_empty());

        // bob is in the group; eve left it, and is back in the room with an old token.
        me.set_e2ee_group(group(4, &["me", "bob"]));
        wait_until("bob is played", || playing(me) == ["bob"]);
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(playing(me), ["bob"], "eve is never played");

        // eve comes back into the group: played. bob leaves it: not, at once.
        me.set_e2ee_group(group(5, &["me", "bob", "eve"]));
        wait_until("eve is played", || playing(me) == ["bob", "eve"]);
        me.set_e2ee_group(group(6, &["me", "eve"]));
        assert_eq!(playing(me), ["eve"]);
        // Out of the group (a reset): nobody.
        me.set_e2ee_group(None);
        assert!(playing(me).is_empty());

        for client in &clients {
            rt.block_on(client.leave());
        }
        drop(lk);
    }

    #[test]
    #[ignore = "runs a LiveKit server: needs livekit-server on PATH (cargo test -p flux-voice -- --ignored)"]
    fn a_departed_member_cannot_pass_frames_off_as_a_members_under_an_old_key() {
        let lk = LiveKit::start();
        let rt = runtime();
        let (sink, heard) = hearing();
        let me = client_with(false, NsOptions::default(), sink);
        let old = vec![0x4b; e2ee::KEY_LEN];
        let new = vec![0x6b; e2ee::KEY_LEN];
        let bob = livekit::prelude::ParticipantIdentity("bob".into());
        // Epoch 4 held bob's key `old`; epoch 6 is at rest (executed, nothing newer), so only
        // its slot is live. carol left at 5: she knows every member's epoch-4 key.
        rt.block_on(me.set_e2ee_key("bob".into(), 4, old.clone())).unwrap();
        rt.block_on(me.set_e2ee_key("bob".into(), 6, new)).unwrap();
        me.set_e2ee_group(group(6, &["me", "bob"]));
        wait_until("bob's epoch-4 slot is overwritten", || {
            me.inner.e2ee.lock().options().key_provider.get_key(&bob, 4) != Some(old.clone())
        });
        rt.block_on(me.join(lk.join("me", "me"))).expect("joined");

        // carol, in the room as "bob" (the server let her in under his identity), sends under
        // bob's epoch-4 key.
        let forger = client_with(false, NsOptions::default(), quiet());
        rt.block_on(forger.set_e2ee_key("bob".into(), 4, old.clone())).unwrap();
        forger.set_send_key_index(4).unwrap();
        rt.block_on(forger.join(lk.join("bob", "bob"))).expect("the forger joined");

        wait_until("bob's frames reach me", || {
            heard.lock().states.iter().any(|(_, who, s)| {
                who == "bob" && matches!(s, EncryptionState::DecryptionFailed | EncryptionState::MissingKey | EncryptionState::Ok)
            })
        });
        std::thread::sleep(Duration::from_secs(2));
        let bobs: Vec<EncryptionState> = heard
            .lock()
            .states
            .iter()
            .filter(|(_, who, _)| who == "bob")
            .map(|(_, _, s)| *s)
            .collect();
        assert!(
            !bobs.contains(&EncryptionState::Ok),
            "a frame under the overwritten epoch-4 key decrypted: {bobs:?}"
        );
        rt.block_on(forger.leave());
        rt.block_on(me.leave());
        drop(lk);
    }

    /// What a test hears from the engine, as it happens: who speaks and each encryption state.
    #[derive(Default)]
    struct Heard {
        speaking: Vec<(Instant, Vec<String>)>,
        states: Vec<(Instant, String, EncryptionState)>,
    }

    fn hearing() -> (EventSink, Arc<Mutex<Heard>>) {
        let heard = Arc::new(Mutex::new(Heard::default()));
        let sink: EventSink = {
            let heard = heard.clone();
            Arc::new(move |event| match event {
                VoiceEvent::Speaking { identities } => heard.lock().speaking.push((Instant::now(), identities)),
                VoiceEvent::Encryption { identity, state, .. } => {
                    heard.lock().states.push((Instant::now(), identity, state))
                }
                _ => {}
            })
        };
        (sink, heard)
    }

    #[test]
    #[ignore = "runs a LiveKit server and headless Chrome: needs livekit-server and node on PATH (cargo test -p flux-voice -- --ignored)"]
    fn frames_the_server_marks_as_its_own_never_skip_decryption() {
        let lk = LiveKit::start();
        let rt = runtime();
        let (sink, heard) = hearing();
        let me = client_with(false, NsOptions::default(), sink);
        let key = vec![0x5c; e2ee::KEY_LEN];
        rt.block_on(me.set_e2ee_key("bob".into(), 0, key.clone())).unwrap();
        me.set_e2ee_group(group(0, &["me", "bob"]));
        rt.block_on(me.join(lk.join("me", "me"))).expect("joined");

        // bob's microphone, rewritten as the server could (scripts/sif-forger/worker.js).
        let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/sif-forger/run.mjs");
        let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
        let mut forger = std::process::Command::new("node")
            .arg(&script)
            .args([lk.url.as_str(), &lk.token("bob", "lounge"), &hex, "0"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("node on PATH");
        let lines = Arc::new(Mutex::new(Vec::<(Instant, serde_json::Value)>::new()));
        {
            let lines = lines.clone();
            let stdout = forger.stdout.take().unwrap();
            std::thread::spawn(move || {
                use std::io::BufRead;
                for line in std::io::BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Ok(value) = serde_json::from_str(&line) {
                        lines.lock().push((Instant::now(), value));
                    }
                }
            });
        }
        let started = |name: &str| {
            lines.lock().iter().find(|(_, v)| v["phase"] == name).map(|(at, _)| *at)
        };
        // bob's inbound audio as libwebrtc counts it: samples played out, and those concealed
        // (no frame reached the decoder). Decoded = played - concealed.
        let samples = Arc::new(Mutex::new(Vec::<(Instant, u64, u64)>::new()));
        let polling = Arc::new(AtomicBool::new(true));
        let poller = {
            let (samples, polling) = (samples.clone(), polling.clone());
            let call = me.inner.call().expect("in the call");
            let handle = me.inner.rt.clone();
            std::thread::spawn(move || {
                while polling.load(Ordering::Relaxed) {
                    let track = call.room.remote_participants().get(&livekit::prelude::ParticipantIdentity("bob".into())).and_then(|p| {
                        p.track_publications().into_values().find_map(|publication| match publication.track() {
                            Some(RemoteTrack::Audio(t)) => Some(t),
                            _ => None,
                        })
                    });
                    if let Some(track) = track {
                        if let Ok(stats) = handle.block_on(track.get_stats()) {
                            for s in stats {
                                if let livekit::webrtc::stats::RtcStats::InboundRtp(rtp) = s {
                                    let a = &rtp.inbound;
                                    samples.lock().push((Instant::now(), a.total_samples_received, a.concealed_samples));
                                }
                            }
                        }
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            })
        };
        let deadline = Instant::now() + Duration::from_secs(60);
        while started("done").is_none() {
            assert!(Instant::now() < deadline, "the forger never finished: {:?}", lines.lock());
            assert!(
                !lines.lock().iter().any(|(_, v)| v.get("error").is_some()),
                "the forger failed: {:?}",
                lines.lock()
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = forger.wait();
        polling.store(false, Ordering::Relaxed);
        poller.join().unwrap();
        let trailer = lines.lock().iter().find_map(|(_, v)| v["trailer"].as_str().map(str::to_string));
        assert!(trailer.is_some_and(|t| !t.is_empty()), "the server sent no trailer to forge with");
        let samples = samples.lock();
        // Samples of bob's decoded (not concealed) between two instants.
        let decoded = |from: Instant, to: Instant| -> u64 {
            let first = samples.iter().find(|(when, ..)| *when >= from);
            let last = samples.iter().rev().find(|(when, ..)| *when <= to);
            match (first, last) {
                (Some((_, t0, c0)), Some((_, t1, c1))) => (t1 - t0).saturating_sub(c1 - c0),
                _ => 0,
            }
        };

        let heard = heard.lock();
        // Whether bob was among the speakers at `at`.
        let speaking_at = |at: Instant| {
            heard
                .speaking
                .iter()
                .rev()
                .find(|(when, _)| *when <= at)
                .is_some_and(|(_, who)| who.iter().any(|w| w == "bob"))
        };
        // bob's encryption states between two instants.
        let states = |from: Instant, to: Instant| -> Vec<EncryptionState> {
            heard
                .states
                .iter()
                .filter(|(when, who, _)| who == "bob" && *when >= from && *when < to)
                .map(|(_, _, s)| *s)
                .collect()
        };
        let phases = ["encrypted", "sif-server", "sif-silence", "lk-rocks", "done"];
        let at: Vec<Instant> = phases.iter().map(|p| started(p).expect(p)).collect();
        let late = |i: usize| at[i + 1] - Duration::from_millis(300);
        // Each phase's middle: a second in, to its last 300 ms (the jitter buffer drains).
        let window = |i: usize| (at[i] + Duration::from_millis(1000), late(i));
        let decoded_in = |i: usize| {
            let (from, to) = window(i);
            decoded(from, to)
        };
        if std::env::var("FLUX_SIF_DEBUG").is_ok() {
            for (i, p) in phases.iter().take(4).enumerate() {
                eprintln!("decoded in {p}: {}", decoded_in(i));
            }
        }
        // The control: frames under bob's key decrypt and play (a fake microphone's tone).
        assert!(decoded_in(0) > 24_000, "bob's encrypted frames were never decoded");
        assert!(
            heard.speaking.iter().any(|(when, who)| *when < at[1] && who.iter().any(|w| w == "bob")),
            "bob's encrypted frames were never heard"
        );
        // In clear with the server's trailer, LiveKit's silence frame with it, or a frame in
        // clear with "LK-ROCKS": not one reaches the decoder (a second of audio is 48,000).
        for (i, what) in [(1, "cleartext with the server's trailer"), (2, "LiveKit's silence frame with the server's trailer"), (3, "cleartext with \"LK-ROCKS\"")] {
            assert!(decoded_in(i) < 4_800, "{what} reached the decoder: {} samples", decoded_in(i));
        }
        assert!(!speaking_at(late(1)) && !speaking_at(late(3)), "a forged frame was played");
        assert!(!states(at[1], at[4]).contains(&EncryptionState::Ok), "a forged frame passed as bob's");
        drop(heard);
        drop(samples);
        rt.block_on(me.leave());
        drop(lk);
    }

    /// me and bob in a call, with keys as the call's group gives them: bob sends with his key
    /// (`bob_key` bytes) and me decrypts him with `bob_key_at_me`.
    fn pair(
        lk: &LiveKit,
        rt: &tokio::runtime::Runtime,
        sink: EventSink,
        bob_key: u8,
        bob_key_at_me: u8,
    ) -> (VoiceClient, VoiceClient) {
        let me = client_with(false, NsOptions::default(), sink);
        let bob = client_with(false, NsOptions::default(), quiet());
        for (c, bobs) in [(&me, bob_key_at_me), (&bob, bob_key)] {
            rt.block_on(c.set_e2ee_key("me".into(), 0, vec![0x11; e2ee::KEY_LEN])).unwrap();
            rt.block_on(c.set_e2ee_key("bob".into(), 0, vec![bobs; e2ee::KEY_LEN])).unwrap();
            c.set_e2ee_group(group(0, &["me", "bob"]));
            c.set_send_key_index(0).unwrap();
        }
        rt.block_on(me.join(lk.join("me", "me"))).expect("joined");
        rt.block_on(bob.join(lk.join("bob", "bob"))).expect("bob joined");
        (me, bob)
    }

    /// What `c`'s frame cryptor last said of `who`'s frames.
    fn reported(c: &VoiceClient, who: &str) -> Option<EncryptionState> {
        c.inner.call()?.encryption.lock().get(who).map(|s| s.reported())
    }

    /// What the call would make of a state it is told: "can't be decrypted"
    /// (UNREADABLE_STATES, src/stores/voice/session.ts), which the call's
    /// header shows as "Check encryption".
    fn warns(state: EncryptionState) -> bool {
        use EncryptionState::*;
        matches!(state, DecryptionFailed | MissingKey | Unencrypted | InternalError)
    }

    /// The states the call was told of `who`'s frames, in order.
    fn told(heard: &Mutex<Heard>, who: &str) -> Vec<EncryptionState> {
        heard.lock().states.iter().filter(|(_, w, _)| w == who).map(|(_, _, s)| *s).collect()
    }

    /// A moderator mutes `identity` as flux-server does (voice_moderation.rs): LiveKit's
    /// RoomService takes their permission to publish.
    fn moderator_mutes(lk: &LiveKit, identity: &str) {
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        use base64::Engine;
        use hmac::Mac;
        use std::io::{Read, Write};
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let claims = serde_json::json!({
            "iss": LK_KEY, "sub": "moderator", "nbf": now - 5, "exp": now + 600,
            "video": { "room": "lounge", "roomAdmin": true },
        });
        let body = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let mut mac = hmac::Hmac::<sha2::Sha256>::new_from_slice(LK_SECRET.as_bytes()).unwrap();
        mac.update(body.as_bytes());
        let token = format!("{body}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()));
        let request = serde_json::json!({
            "room": "lounge", "identity": identity,
            // TrackSource MICROPHONE, as flux-server allows.
            "permission": { "canPublish": false, "canSubscribe": true, "canPublishData": true, "canPublishSources": [2] },
        })
        .to_string();
        let host = lk.url.trim_start_matches("ws://");
        let mut s = std::net::TcpStream::connect(host).unwrap();
        write!(
            s,
            "POST /twirp/livekit.RoomService/UpdateParticipant HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{request}",
            request.len()
        )
        .unwrap();
        let mut response = String::new();
        let _ = s.read_to_string(&mut response);
        assert!(response.starts_with("HTTP/1.1 200"), "UpdateParticipant: {response}");
    }

    /// Muting, deafening, push to talk let go of and a moderator's mute stop
    /// someone's microphone, and LiveKit's SFU sends a second of Opus silence
    /// of its own on it as it stops, which never decrypts here (no frame skips
    /// decryption). None of it may reach the call as frames that don't decrypt.
    #[test]
    #[ignore = "runs a LiveKit server: needs livekit-server on PATH (cargo test -p flux-voice -- --ignored)"]
    fn going_quiet_never_reads_as_frames_that_dont_decrypt() {
        let lk = LiveKit::start();
        let rt = runtime();
        let (sink, heard) = hearing();
        let (me, bob) = pair(&lk, &rt, sink, 0x22, 0x22);
        let decrypts = || reported(&me, "bob") == Some(EncryptionState::Ok);
        let fails = || reported(&me, "bob").is_some_and(|s| s != EncryptionState::Ok);
        wait_until("bob's frames decrypt", decrypts);

        // Quiet a while (longer than a failure takes to be said), then back, for each way of
        // going quiet. The server's silence must have failed to decrypt each time, or there was
        // nothing to test.
        let round = |what: &str, go_quiet: &dyn Fn(), quiet_for: Duration, back: &dyn Fn()| {
            go_quiet();
            wait_until(&format!("the server's silence fails to decrypt ({what})"), fails);
            std::thread::sleep(quiet_for);
            back();
            wait_until(&format!("bob decrypts again ({what})"), decrypts);
            assert!(!told(&heard, "bob").into_iter().any(warns), "{what}: {:?}", told(&heard, "bob"));
        };
        let long = e2ee::UNREADABLE_AFTER + Duration::from_secs(1);
        round("mute", &|| bob.set_muted(true), long, &|| bob.set_muted(false));
        round("a quick mute", &|| bob.set_muted(true), Duration::from_millis(300), &|| bob.set_muted(false));
        round("deafen", &|| bob.set_deafened(true), long, &|| bob.set_deafened(false));
        let push_to_talk = |on: bool| {
            let mode = if on { InputMode::PushToTalk } else { InputMode::VoiceActivity };
            rt.block_on(bob.configure(input_mode(mode))).unwrap();
        };
        let hold = |down: bool| bob.set_hold(HoldKey::Talk, HoldSource::Window, down);
        round("push to talk", &|| push_to_talk(true), long, &|| hold(true));
        round("the talk key let go", &|| hold(false), long, &|| hold(true));
        round("the talk key pressed again at once", &|| hold(false), Duration::from_millis(300), &|| hold(true));
        hold(false);
        push_to_talk(false);
        wait_until("bob's frames decrypt", decrypts);

        // A moderator's mute takes bob's microphone away altogether.
        moderator_mutes(&lk, "bob");
        wait_until("bob's microphone goes", || !mic_live(&me.inner.call().unwrap().room, "bob"));
        std::thread::sleep(long);
        let said = told(&heard, "bob");
        assert!(!said.iter().copied().any(warns), "a moderator's mute: {said:?}");
        assert!(said.contains(&EncryptionState::Ok), "bob was heard: {said:?}");

        rt.block_on(bob.leave());
        rt.block_on(me.leave());
        drop(lk);
    }

    /// A key holder whose frames really don't decrypt here (this client has
    /// the wrong key for them) is said to be whenever they send, before a
    /// mute and after it, until the right key comes.
    #[test]
    #[ignore = "runs a LiveKit server: needs livekit-server on PATH (cargo test -p flux-voice -- --ignored)"]
    fn frames_that_dont_decrypt_while_sent_are_said_to() {
        let lk = LiveKit::start();
        let rt = runtime();
        let (sink, heard) = hearing();
        let (me, bob) = pair(&lk, &rt, sink, 0x22, 0x33);
        let last = || told(&heard, "bob").last().copied();
        wait_until("bob's frames fail to decrypt", || reported(&me, "bob").is_some_and(|s| s != EncryptionState::Ok));
        let failing = Instant::now();
        wait_until("the call is told", || last().is_some_and(warns));
        assert!(
            failing.elapsed() >= e2ee::UNREADABLE_AFTER - Duration::from_millis(300),
            "said only once it lasted: after {:?}",
            failing.elapsed()
        );
        assert!(told(&heard, "bob").into_iter().all(warns), "{:?}", told(&heard, "bob"));

        // Muted, nothing of his comes, so nothing is said of it; unmuted, what he sends still
        // doesn't decrypt, and that is said again once it has lasted.
        bob.set_muted(true);
        wait_until("bob's mute takes it back", || last() == Some(EncryptionState::New));
        std::thread::sleep(Duration::from_secs(1));
        bob.set_muted(false);
        let unmuted = Instant::now();
        wait_until("said again", || last().is_some_and(warns));
        assert!(unmuted.elapsed() >= e2ee::UNREADABLE_AFTER - Duration::from_millis(300));

        // The right key: bob decrypts, and the call hears so.
        rt.block_on(me.set_e2ee_key("bob".into(), 0, vec![0x22; e2ee::KEY_LEN])).unwrap();
        wait_until("bob decrypts, and the call is told", || last() == Some(EncryptionState::Ok));

        rt.block_on(bob.leave());
        rt.block_on(me.leave());
        drop(lk);
    }

    #[test]
    #[ignore = "runs a LiveKit server: needs livekit-server on PATH (cargo test -p flux-voice -- --ignored)"]
    fn a_token_for_someone_else_is_refused() {
        let lk = LiveKit::start();
        let rt = runtime();
        let me = client_with(false, NsOptions::default(), quiet());
        // Signed in as "me", given a token for "bob" by the server.
        let err = rt
            .block_on(me.join(lk.join("bob", "me")))
            .expect_err("joined as someone else");
        assert!(err.to_string().contains("\"bob\""), "{err}");
        assert!(me.inner.call().is_none(), "no call is left behind");
        // The right one works.
        rt.block_on(me.join(lk.join("me", "me"))).expect("joined as me");
        rt.block_on(me.leave());
        drop(lk);
    }

    /// Waits until no model is being built ahead.
    fn wait_for_prepare(c: &VoiceClient) {
        wait_until("the build ahead ended", || {
            c.inner.prepare.lock().building.is_none()
        });
    }

    /// The noise model outlives the audio runtime: the next run (a call or
    /// the mic test) runs the same instance instead of building another,
    /// and turning noise suppression on or off drops it.
    #[test]
    fn the_noise_model_stays_loaded_between_runs() {
        let rt = runtime();
        // Built by the first run (off here, which builds without
        // DPDFNet-2's weights), kept after it.
        let client = client_with(false, NsOptions::default(), quiet());
        assert_eq!(kept(&client), None);
        rt.block_on(client.set_mic_test(true)).unwrap();
        assert_eq!(kept(&client), None, "in use");
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert_eq!(kept(&client), Some(NsModel::Off));

        // Turning noise suppression on drops it. The DPDFNet-2 kept instead
        // is the instance the next run processes with, and comes back.
        rt.block_on(client.configure(noise_suppression(true)))
            .unwrap();
        assert_eq!(kept(&client), None);
        let frames = Arc::new(AtomicU64::new(0));
        *client.inner.kept_model.lock() = Some(counting(&frames));
        rt.block_on(client.set_mic_test(true)).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        let during = frames.load(Ordering::Relaxed);
        assert!(during >= 10, "{during} frames through the kept model");
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert_eq!(kept(&client), Some(NsModel::DpdfNet2));
        rt.block_on(client.set_mic_test(true)).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert!(frames.load(Ordering::Relaxed) >= during + 10, "kept again");
        rt.block_on(client.set_mic_test(false)).unwrap();

        // Turning it off drops it.
        rt.block_on(client.configure(noise_suppression(false)))
            .unwrap();
        assert_eq!(kept(&client), None);
    }

    /// The gain control outlives the audio runtime as the noise model does,
    /// so a call starts at the level the last one ended at; turning gain
    /// control off or on starts it fresh.
    #[test]
    fn the_gain_control_is_kept_between_runs() {
        let rt = runtime();
        let client = client_with(false, NsOptions::default(), quiet());
        assert!(client.inner.kept_gain.lock().is_none());
        rt.block_on(client.set_mic_test(true)).unwrap();
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert!(client.inner.kept_gain.lock().is_some(), "handed back");
        rt.block_on(client.set_mic_test(true)).unwrap();
        assert!(client.inner.kept_gain.lock().is_none(), "in use");
        rt.block_on(client.set_mic_test(false)).unwrap();
        rt.block_on(client.configure(SettingsPatch {
            auto_gain_control: Some(false),
            ..Default::default()
        }))
        .unwrap();
        assert!(client.inner.kept_gain.lock().is_none(), "turned off: dropped");
    }

    /// Once asked (at launch), the client builds the settings' model before
    /// any run needs it, the first run takes it, and turning noise
    /// suppression on before the next run builds DPDFNet-2.
    #[test]
    fn the_noise_model_is_built_ahead_once_asked() {
        let rt = runtime();
        let client = client_with(false, NsOptions::default(), quiet());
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
        assert_eq!(kept(&client), Some(NsModel::Off));
        // Asking again builds nothing more.
        client.prepare_noise_model();
        assert!(client.inner.prepare.lock().building.is_none());

        rt.block_on(client.set_mic_test(true)).unwrap();
        assert_eq!(kept(&client), None, "in use");
        assert_eq!(client.inner.stats().model, "off", "the run's model");
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert_eq!(kept(&client), Some(NsModel::Off));

        // On: DPDFNet-2 is built ahead, or without its weights noise
        // suppression is off for the session (the next test).
        rt.block_on(client.configure(noise_suppression(true)))
            .unwrap();
        if weights() {
            wait_until("DPDFNet-2 built ahead", || {
                kept(&client) == Some(NsModel::DpdfNet2)
            });
        } else {
            wait_until("off, built ahead instead", || {
                kept(&client) == Some(NsModel::Off)
            });
            assert_eq!(*client.inner.noise_off.lock(), Some(NoiseOff::Unavailable));
        }
    }

    /// A run that starts while its model is being built ahead waits for
    /// that build and runs its model rather than building another; a build
    /// the settings moved away from meanwhile is not kept.
    #[test]
    fn a_run_waits_for_the_model_being_built_ahead() {
        let client = client_with(true, NsOptions::default(), quiet());
        let inner = client.inner.clone();
        // A build ahead under way, as `prepare_model` marks one.
        let mark = |inner: &Inner| {
            let mut p = inner.prepare.lock();
            p.building = Some((NsModel::DpdfNet2, p.generation));
            p.generation
        };

        let generation = mark(&inner);
        let frames = Arc::new(AtomicU64::new(0));
        std::thread::scope(|s| {
            let start = s.spawn(|| inner.set_mic_test(true));
            std::thread::sleep(Duration::from_millis(300));
            assert!(!start.is_finished(), "the run waits for the build");
            assert!(inner.audio().is_none());
            inner.prepared_model(generation, NsModel::DpdfNet2, Some(counting(&frames)));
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
        inner.prepared_model(generation, NsModel::DpdfNet2, Some(counting(&frames)));
        assert!(inner.kept_model.lock().is_none());
    }

    /// When DPDFNet-2 cannot load, calls and the mic test go on without
    /// noise suppression, and the client says so once; turning it off and
    /// on again tries again.
    #[test]
    fn a_model_that_cannot_load_leaves_noise_suppression_off_said_once() {
        let rt = runtime();
        let (events, said) = noise_events();
        let missing = NsOptions {
            models_dir: Some("/nonexistent-flux-models".into()),
        };
        let client = client_with(true, missing, events);

        // A run that has to build it starts all the same.
        rt.block_on(client.set_mic_test(true)).unwrap();
        let stats = client.inner.stats();
        assert!(stats.running);
        assert_eq!(stats.model, "off");
        assert_eq!(stats.noise_off, Some(NoiseOff::Unavailable));
        rt.block_on(client.set_mic_test(false)).unwrap();
        // The build ahead at launch and the next run say nothing more.
        client.prepare_noise_model();
        wait_until("off, built ahead", || kept(&client) == Some(NsModel::Off));
        rt.block_on(client.set_mic_test(true)).unwrap();
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert_eq!(*said.lock(), [Some(NoiseOff::Unavailable)]);

        // Off clears the reason; on again tries the build ahead again.
        rt.block_on(client.configure(noise_suppression(false)))
            .unwrap();
        assert_eq!(client.inner.stats().noise_off, None);
        rt.block_on(client.configure(noise_suppression(true)))
            .unwrap();
        wait_until("the build ahead failed again", || {
            client.inner.noise_off.lock().is_some()
        });

        // During a run, turning it on fails the same way and the run goes
        // on, without it.
        rt.block_on(client.configure(noise_suppression(false)))
            .unwrap();
        rt.block_on(client.set_mic_test(true)).unwrap();
        let settings = rt
            .block_on(client.configure(noise_suppression(true)))
            .unwrap();
        assert!(settings.noise_suppression);
        let stats = client.inner.stats();
        assert!(stats.running);
        assert_eq!((stats.model.as_str(), stats.switching), ("off", false));
        rt.block_on(client.set_mic_test(false)).unwrap();
        let off = Some(NoiseOff::Unavailable);
        assert_eq!(*said.lock(), [off, None, off, None, off]);
    }

    /// A computer that cannot keep up with DPDFNet-2 keeps it all the same:
    /// only the user's switch turns noise suppression off, and nothing is
    /// said.
    #[test]
    fn noise_suppression_stays_on_however_slow_it_runs() {
        let rt = runtime();
        let (events, said) = noise_events();
        let client = client_with(true, NsOptions::default(), events);
        // DPDFNet-2 taking 8 ms of every 10.
        let frames = Arc::new(AtomicU64::new(0));
        *client.inner.kept_model.lock() = Some(Box::new(Stand {
            frames: frames.clone(),
            frame_ms: 8,
        }));
        rt.block_on(client.set_mic_test(true)).unwrap();
        // Past the 8 s after which the client once turned it off (three slow
        // 2 s windows after the first), and the 230 ms that took.
        std::thread::sleep(Duration::from_millis(9_000));
        let stats = client.inner.stats();
        assert_eq!((stats.model.as_str(), stats.switching), ("dpdfnet2", false));
        assert_eq!(stats.noise_off, None);
        let n = frames.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(200));
        assert!(frames.load(Ordering::Relaxed) > n, "the model still runs");
        rt.block_on(client.set_mic_test(false)).unwrap();
        assert_eq!(kept(&client), Some(NsModel::DpdfNet2));
        assert!(said.lock().is_empty());
    }

    /// The ticker sleeps while nothing runs, wakes when the audio runtime
    /// starts (stats at the mic test's 10 Hz) and goes back to sleep after.
    #[test]
    fn the_ticker_runs_only_while_audio_does() {
        let stats = Arc::new(AtomicU64::new(0));
        let client = client_with(false, NsOptions::default(), {
            let stats = stats.clone();
            Arc::new(move |e| {
                if matches!(e, VoiceEvent::Stats { .. }) {
                    stats.fetch_add(1, Ordering::Relaxed);
                }
            })
        });
        let rt = runtime();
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

    // ---- The microphone gate ----

    fn input_mode(mode: InputMode) -> SettingsPatch {
        SettingsPatch {
            input_mode: Some(mode),
            ..Default::default()
        }
    }

    /// What the capture sends now: the microphone (true) or silence.
    fn sending(c: &VoiceClient) -> bool {
        let audio = c.inner.audio().expect("audio running");
        let on = audio.capture.transmit.load(Ordering::Relaxed);
        assert_eq!(on, c.transmitting(), "the capture follows the gate");
        on
    }

    /// The `Mic` events, in order: whether the microphone was sent.
    fn mic_events() -> (EventSink, Arc<Mutex<Vec<bool>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink: EventSink = {
            let seen = seen.clone();
            Arc::new(move |e| {
                if let VoiceEvent::Mic { transmitting, .. } = e {
                    seen.lock().push(transmitting);
                }
            })
        };
        (sink, seen)
    }

    /// A client in push to talk with its audio running (the mic test, which
    /// starts the same runtime a call does).
    fn push_to_talk_client(events: EventSink) -> (VoiceClient, tokio::runtime::Runtime) {
        let rt = runtime();
        let client = client_with(false, NsOptions::default(), events);
        rt.block_on(client.configure(input_mode(InputMode::PushToTalk)))
            .unwrap();
        rt.block_on(client.set_mic_test(true)).unwrap();
        (client, rt)
    }

    /// Under push to talk the microphone is sent only while the key is
    /// held. Unmuting, undeafening and letting go of push to mute open
    /// nothing; muting and deafening close it even while the key is held.
    #[test]
    fn push_to_talk_sends_only_while_the_key_is_held() {
        let (events, said) = mic_events();
        let (c, rt) = push_to_talk_client(events);
        assert!(!sending(&c), "idle under push to talk");

        c.set_muted(false);
        assert!(!sending(&c), "unmuting doesn't open it");
        c.set_deafened(true);
        c.set_deafened(false);
        assert!(!sending(&c), "undeafening doesn't open it");
        c.set_hold(HoldKey::Mute, HoldSource::Window, true);
        c.set_hold(HoldKey::Mute, HoldSource::Window, false);
        assert!(!sending(&c), "push to mute's release doesn't open it");

        c.set_hold(HoldKey::Talk, HoldSource::Window, true);
        assert!(sending(&c), "held");
        c.set_muted(true);
        assert!(!sending(&c), "muted means silent, key or not");
        c.set_muted(false);
        assert!(sending(&c));
        c.set_deafened(true);
        assert!(!sending(&c), "deafened means silent, key or not");
        c.set_deafened(false);
        assert!(sending(&c));
        c.set_hold(HoldKey::Mute, HoldSource::Shell, true);
        assert!(!sending(&c), "push to mute wins over push to talk");
        c.set_hold(HoldKey::Mute, HoldSource::Shell, false);
        assert!(sending(&c));
        c.set_hold(HoldKey::Talk, HoldSource::Window, false);
        assert!(!sending(&c), "released");

        assert_eq!(
            *said.lock(),
            // Closed by turning push to talk on, then each change.
            [false, true, false, true, false, true, false, true, false],
            "the UI hears every change, and only changes"
        );
        rt.block_on(c.set_mic_test(false)).unwrap();
    }

    /// The shell's hook and the window each hold the key on their own: two
    /// reports of one press change nothing, and the key is let go only when
    /// both have let go of it.
    #[test]
    fn the_hook_and_the_window_hold_the_key_together() {
        let (c, rt) = push_to_talk_client(quiet());
        c.set_hold(HoldKey::Talk, HoldSource::Shell, true);
        c.set_hold(HoldKey::Talk, HoldSource::Shell, true);
        c.set_hold(HoldKey::Talk, HoldSource::Window, true);
        assert!(sending(&c));
        c.set_hold(HoldKey::Talk, HoldSource::Window, false);
        assert!(sending(&c), "the hook still holds it");
        c.set_hold(HoldKey::Talk, HoldSource::Shell, false);
        assert!(!sending(&c));
        c.set_hold(HoldKey::Talk, HoldSource::Shell, false);
        c.set_hold(HoldKey::Talk, HoldSource::Window, false);
        assert!(!sending(&c), "a second release changes nothing");

        // A hook that never hears the key leaves the window's presses working.
        c.set_hold(HoldKey::Talk, HoldSource::Window, true);
        assert!(sending(&c));
        c.set_hold(HoldKey::Talk, HoldSource::Window, false);
        assert!(!sending(&c));
        rt.block_on(c.set_mic_test(false)).unwrap();
    }

    /// The push-to-talk sounds a run of hold-key reports plays in a call,
    /// both sounds on: each report moves the gate as `set_hold` does.
    fn cues(push_to_talk: bool, muted: bool, reports: &[(HoldKey, HoldSource, bool)]) -> Vec<Cue> {
        let settings = VoiceSettings::default();
        let mut gate = MicGate {
            push_to_talk,
            muted,
            ..MicGate::default()
        };
        reports
            .iter()
            .filter_map(|&(key, source, down)| {
                let before = gate;
                gate.hold(key, source, down);
                hold_cue(&before, &gate, true, &settings)
            })
            .collect()
    }

    /// Push to talk's press plays "on" and its release "off"; push to
    /// mute's press "off" and its release "on". The window and the hook
    /// each report a press, and a held key repeats: one sound each way.
    #[test]
    fn push_to_talk_sounds_once_a_press_and_once_a_release() {
        use HoldKey::{Mute, Talk};
        use HoldSource::{Shell, Window};
        let talk = [
            (Talk, Shell, true),
            (Talk, Window, true),
            (Talk, Shell, true),
            (Talk, Window, true),
            (Talk, Window, false),
            (Talk, Shell, false),
            (Talk, Shell, false),
        ];
        assert_eq!(cues(true, false, &talk), [Cue::On, Cue::Off]);
        let hush = [
            (Mute, Shell, true),
            (Mute, Window, true),
            (Mute, Shell, true),
            (Mute, Shell, false),
            (Mute, Window, false),
        ];
        assert_eq!(cues(false, false, &hush), [Cue::Off, Cue::On]);
        // Push to mute under push to talk with the talk key up: nothing
        // opens or closes, so nothing sounds.
        assert!(cues(true, false, &[(Mute, Shell, true), (Mute, Shell, false)]).is_empty());
        // With the talk key held, push to mute closes it and opens it again.
        let both = [
            (Talk, Shell, true),
            (Mute, Window, true),
            (Mute, Window, false),
            (Talk, Shell, false),
        ];
        assert_eq!(cues(true, false, &both), [Cue::On, Cue::Off, Cue::On, Cue::Off]);
        // Muted, no key moves what is sent: no sound.
        assert!(cues(true, true, &talk).is_empty());
        assert!(cues(false, true, &hush).is_empty());
    }

    /// Outside a call no sound plays, and each sound can be turned off on
    /// its own.
    #[test]
    fn push_to_talk_sounds_only_in_a_call_and_as_set() {
        let closed = MicGate {
            push_to_talk: true,
            ..MicGate::default()
        };
        let mut open = closed;
        open.hold(HoldKey::Talk, HoldSource::Shell, true);
        let both = VoiceSettings::default();
        assert_eq!(hold_cue(&closed, &open, true, &both), Some(Cue::On));
        assert_eq!(hold_cue(&open, &closed, true, &both), Some(Cue::Off));
        assert_eq!(hold_cue(&closed, &open, false, &both), None, "outside a call");
        assert_eq!(hold_cue(&open, &closed, false, &both), None);
        let no_on = VoiceSettings {
            push_to_talk_on_sound: false,
            ..VoiceSettings::default()
        };
        assert_eq!(hold_cue(&closed, &open, true, &no_on), None);
        assert_eq!(hold_cue(&open, &closed, true, &no_on), Some(Cue::Off));
        let no_off = VoiceSettings {
            push_to_talk_off_sound: false,
            ..VoiceSettings::default()
        };
        assert_eq!(hold_cue(&closed, &open, true, &no_off), Some(Cue::On));
        assert_eq!(hold_cue(&open, &closed, true, &no_off), None);
    }

    /// The mic test runs the audio a call does, but it is no call: the keys
    /// move the gate and play nothing.
    #[test]
    fn no_push_to_talk_sound_outside_a_call() {
        let (c, rt) = push_to_talk_client(quiet());
        for _ in 0..3 {
            c.set_hold(HoldKey::Talk, HoldSource::Shell, true);
            assert!(sending(&c));
            c.set_hold(HoldKey::Talk, HoldSource::Shell, false);
            c.set_hold(HoldKey::Mute, HoldSource::Window, true);
            c.set_hold(HoldKey::Mute, HoldSource::Window, false);
        }
        let audio = c.inner.audio().expect("the mic test's audio");
        assert_eq!(audio.playout.stats.cues.load(Ordering::Relaxed), 0);
        rt.block_on(c.set_mic_test(false)).unwrap();
    }

    /// Switching the input mode applies at once: turning push to talk on
    /// closes the microphone until the key is pressed again, even one held
    /// across the switch; turning it off returns to voice activity with the
    /// mute as it was.
    #[test]
    fn switching_the_input_mode_applies_at_once() {
        let rt = runtime();
        let c = client_with(false, NsOptions::default(), quiet());
        rt.block_on(c.set_mic_test(true)).unwrap();
        assert!(sending(&c), "voice activity, unmuted");
        // The key does nothing in voice activity, but it is held.
        c.set_hold(HoldKey::Talk, HoldSource::Shell, true);

        rt.block_on(c.configure(input_mode(InputMode::PushToTalk)))
            .unwrap();
        assert!(!sending(&c), "on: closed until the key goes down again");
        c.set_hold(HoldKey::Talk, HoldSource::Shell, true);
        assert!(sending(&c));

        rt.block_on(c.configure(input_mode(InputMode::VoiceActivity)))
            .unwrap();
        assert!(sending(&c), "off: voice activity, unmuted");
        c.set_muted(true);
        rt.block_on(c.configure(input_mode(InputMode::PushToTalk)))
            .unwrap();
        c.set_hold(HoldKey::Talk, HoldSource::Shell, true);
        assert!(!sending(&c), "the mute stays a layer of its own");
        rt.block_on(c.configure(input_mode(InputMode::VoiceActivity)))
            .unwrap();
        assert!(!sending(&c), "off: still muted");
        rt.block_on(c.set_mic_test(false)).unwrap();
    }

    /// Restarting the audio runtime, switching devices and changing any
    /// other setting never opens push to talk.
    #[test]
    fn restarts_and_settings_never_open_push_to_talk() {
        let (c, rt) = push_to_talk_client(quiet());
        for patch in [
            SettingsPatch {
                input_device: Some("sim:mic".into()),
                ..Default::default()
            },
            SettingsPatch {
                output_device: Some("sim:speaker".into()),
                ..Default::default()
            },
            SettingsPatch {
                voice_gating: Some(true),
                ..Default::default()
            },
            SettingsPatch {
                voice_gating: Some(false),
                echo_cancellation: Some(false),
                auto_gain_control: Some(false),
                mic_volume: Some(1.5),
                sensitivity: Some(0.1),
                ..Default::default()
            },
            noise_suppression(false),
            // The input mode sent again, as every join does.
            input_mode(InputMode::PushToTalk),
        ] {
            rt.block_on(c.configure(patch)).unwrap();
            assert!(!sending(&c));
        }
        assert!(!c.inner.audio().unwrap().capture.gating.load(Ordering::Relaxed), "the key decides, not the speech gate");

        // A new runtime starts closed.
        rt.block_on(c.set_mic_test(false)).unwrap();
        rt.block_on(c.set_mic_test(true)).unwrap();
        assert!(!sending(&c));
        // And one started while the key is held starts open.
        c.set_hold(HoldKey::Talk, HoldSource::Window, true);
        rt.block_on(c.set_mic_test(false)).unwrap();
        rt.block_on(c.set_mic_test(true)).unwrap();
        assert!(sending(&c));
        rt.block_on(c.set_mic_test(false)).unwrap();
    }

    /// Leaving lets go of every hold key, so a key-up lost at the end of one
    /// call can't open the next.
    #[test]
    fn leaving_lets_go_of_the_keys() {
        let (c, rt) = push_to_talk_client(quiet());
        c.set_hold(HoldKey::Talk, HoldSource::Shell, true);
        c.set_hold(HoldKey::Talk, HoldSource::Window, true);
        assert!(sending(&c));
        rt.block_on(c.leave());
        // The mic test kept the runtime running.
        assert!(!sending(&c));
        rt.block_on(c.set_mic_test(false)).unwrap();
    }

    /// Push to mute is a layer of its own: letting go of it never unmutes
    /// someone who had muted themselves.
    #[test]
    fn push_to_mute_never_unmutes() {
        let rt = runtime();
        let c = client_with(false, NsOptions::default(), quiet());
        rt.block_on(c.set_mic_test(true)).unwrap();
        c.set_hold(HoldKey::Mute, HoldSource::Shell, true);
        assert!(!sending(&c));
        c.set_hold(HoldKey::Mute, HoldSource::Shell, false);
        assert!(sending(&c));
        c.set_muted(true);
        c.set_hold(HoldKey::Mute, HoldSource::Shell, true);
        c.set_hold(HoldKey::Mute, HoldSource::Shell, false);
        assert!(!sending(&c), "still muted");
        rt.block_on(c.set_mic_test(false)).unwrap();
    }

    /// A moderator's mute and deafen hold whatever the user does, key and
    /// unmute included.
    #[test]
    fn the_servers_mute_holds_whatever_the_user_does() {
        let (c, rt) = push_to_talk_client(quiet());
        c.inner.update_gate("test", |g| g.server_muted = true);
        c.set_hold(HoldKey::Talk, HoldSource::Window, true);
        c.set_muted(false);
        assert!(!sending(&c));
        c.inner.update_gate("test", |g| {
            g.server_muted = false;
            g.server_deafened = true;
        });
        assert!(!sending(&c), "deafened by the server: muted too");
        c.inner.update_gate("test", |g| g.server_deafened = false);
        assert!(sending(&c), "lifted, with the key still held");
        rt.block_on(c.set_mic_test(false)).unwrap();
    }

    /// The server's permissions as the gate reads them, and who counts as
    /// someone in the call: a member a moderator muted (who may not publish)
    /// still does; only the screen room's watcher identities don't.
    #[test]
    fn a_member_the_server_muted_is_still_in_the_call() {
        assert_eq!(server_state(None), (false, false));
        assert_eq!(server_state(Some((true, true))), (false, false));
        assert_eq!(server_state(Some((false, true))), (true, false));
        assert_eq!(server_state(Some((false, false))), (true, true));
        assert!(!is_watcher("2f7c9a"));
        assert!(is_watcher("2f7c9a-viewer"));
        assert!(is_watcher("2f7c9a-stream"));
    }

    /// Many threads pressing and releasing at once (the hook's worker, UI
    /// commands): whatever came last is what the capture does.
    #[test]
    fn concurrent_changes_end_where_the_last_one_left_them() {
        let (c, rt) = push_to_talk_client(quiet());
        std::thread::scope(|s| {
            for t in 0..4 {
                let c = &c;
                s.spawn(move || {
                    for i in 0..500 {
                        let source = if t % 2 == 0 { HoldSource::Shell } else { HoldSource::Window };
                        c.set_hold(HoldKey::Talk, source, i % 2 == 0);
                        if t == 3 {
                            c.set_muted(i % 3 == 0);
                        }
                    }
                });
            }
        });
        c.set_muted(false);
        c.set_hold(HoldKey::Talk, HoldSource::Shell, false);
        c.set_hold(HoldKey::Talk, HoldSource::Window, false);
        assert!(!sending(&c));
        rt.block_on(c.set_mic_test(false)).unwrap();
    }
}
