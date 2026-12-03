//! The capture-side voice engine.
//!
//! ```text
//! mic ──► sanitize ──► [HPF + AEC3] ──► [noise model] ──► [AGC2] ──► limiter ──► VAD ──► gate ──► out
//!                          ▲  (WebRTC APM)  (swappable,       (APM)               (Silero, on
//! far end (playback) ──────┘                 crossfaded)                           what is sent)
//! ```
//!
//! [`EngineConfig::agc_before_ns`] moves AGC2 in front of the noise model
//! (the order some apps use). On the 38 DNS5 headset clips that scores
//! DNSMOS OVRL 2.621 against 2.626 with DPDFNet-2 (BAK 3.72 against 3.77)
//! and 2.574 against 2.583 with DeepFilterNet3, and leaves the same noise
//! between words relative to the speech (about 70 dB down with DPDFNet-2)
//! at a 2 dB lower level, so the default runs AGC2 after the model.
//!
//! Threading model (the usual one for real-time audio):
//! * [`VoiceEngine`] lives on the capture/audio thread and is driven one
//!   10 ms frame at a time by [`VoiceEngine::process_capture`]. It never
//!   blocks, and it does not allocate or free in steady state.
//! * [`RenderSink`] goes to the playback thread, which pushes what it plays
//!   (the echo reference) through a lock-free ring buffer.
//! * [`EngineController`] goes to the control/UI side. It builds models and
//!   APM instances on its own thread, sends them to the engine through a
//!   lock-free queue, and takes the replaced ones back to free them there.
//! * [`EngineStats`] is a cheap, clonable view of the latest speech
//!   probability, levels and model state for speaking indicators.

use std::any::Any;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use rtrb::{Consumer, Producer, RingBuffer};

use crate::analysis::power_db;
#[cfg(feature = "webrtc-apm")]
use crate::apm::{Apm, ApmConfig};
use crate::dsp::biquad::HighPass;
use crate::dsp::denormal::FlushDenormals;
use crate::dsp::limiter::{Limiter, LimiterConfig};
use crate::frame::{sanitize, Frame, FRAME_SIZE, SAMPLE_RATE};
use crate::ns::{CrossfadeConfig, NoiseSuppressor, NsError, NsModel, NsOptions, SuppressorSlot};
use crate::vad::{Gate, SpeechDetector, VadConfig};

/// Latency of the AEC3 front end: the APM's 48 kHz three-band filter bank
/// (~46 samples) plus AEC3's block framing, measured from the phase slope
/// of its transfer function and checked by the tests.
pub const AEC_FRONT_LATENCY: usize = 238;
/// Latency added by the AGC2 APM instance (full band, no band split).
pub const AGC_LATENCY: usize = 0;
/// How often (in capture frames) the echo canceller's statistics are
/// published: every 500 ms.
const ECHO_STATS_INTERVAL: u32 = 50;

#[derive(Clone, Debug)]
pub struct EngineConfig {
    /// 80 Hz high-pass (WebRTC APM's, or a Rust biquad without the APM).
    pub high_pass: bool,
    /// WebRTC AEC3. Needs the far-end signal via [`RenderSink`] or
    /// [`VoiceEngine::push_render`].
    pub echo_cancellation: bool,
    /// WebRTC AGC2 adaptive digital gain (includes its own limiter).
    pub auto_gain: bool,
    /// Run AGC2 before the noise model instead of after it.
    pub agc_before_ns: bool,
    /// Final safety limiter.
    pub limiter: Option<LimiterConfig>,
    pub noise_model: NsModel,
    /// Built instead when `noise_model` cannot be (its weights file is
    /// missing, it is not compiled in).
    pub fallback_model: Option<NsModel>,
    pub ns_options: NsOptions,
    pub crossfade: CrossfadeConfig,
    pub vad: VadConfig,
    /// AEC3 delay hint (playback + capture device latency), in ms.
    pub stream_delay_ms: i32,
    /// Capacity of the far-end queue, in ms.
    pub render_queue_ms: u32,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            high_pass: true,
            echo_cancellation: true,
            auto_gain: true,
            agc_before_ns: false,
            limiter: Some(LimiterConfig::default()),
            noise_model: default_model(),
            fallback_model: Some(fallback_model()),
            ns_options: NsOptions::default(),
            crossfade: CrossfadeConfig::default(),
            vad: VadConfig::default(),
            stream_delay_ms: 0,
            render_queue_ms: 500,
        }
    }
}

/// The default noise model: DPDFNet-2 when compiled in. It scores best
/// on the full capture chain (DNSMOS OVRL 2.63 against 2.58 for
/// DeepFilterNet3 on the DNS5 headset set) and keeps speech intact under
/// keyboard noise, where DeepFilterNet3 damages it; it costs about 4 ms per
/// 10 ms frame and 50 ms of delay. Its weights load from the models
/// directory; without them the engine builds [`fallback_model`] instead.
pub fn default_model() -> NsModel {
    if NsModel::DpdfNet2.compiled_in() {
        NsModel::DpdfNet2
    } else {
        fallback_model()
    }
}

/// Best compiled-in model that needs no external weight file (and does not
/// damage clean speech, which rules out FastEnhancer): the light choice for
/// machines too slow for DPDFNet-2, and the fallback when its weights are
/// missing.
pub fn fallback_model() -> NsModel {
    [NsModel::DeepFilterNet3, NsModel::RnNoise, NsModel::WebRtc]
        .into_iter()
        .find(|m| m.compiled_in())
        .unwrap_or(NsModel::Off)
}

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error(transparent)]
    Ns(#[from] NsError),
    #[error("{0} needs the webrtc-apm feature")]
    ApmUnavailable(&'static str),
    #[error("engine command queue is full; is the engine being driven?")]
    QueueFull,
    #[error("{0} cannot keep up with real time; it is available for offline evaluation only")]
    NotRealtime(NsModel),
}

fn build_realtime(
    model: NsModel,
    opts: &NsOptions,
) -> Result<Box<dyn NoiseSuppressor>, EngineError> {
    if !model.is_realtime() {
        return Err(EngineError::NotRealtime(model));
    }
    Ok(model.build(opts)?)
}

/// Per-frame results returned by [`VoiceEngine::process_capture`].
#[derive(Clone, Copy, Debug)]
pub struct CaptureStats {
    pub speech_probability: f32,
    pub voice_active: bool,
    pub input_dbfs: f32,
    pub output_dbfs: f32,
    pub model: NsModel,
    pub switching: bool,
    pub latency_samples: usize,
}

enum Command {
    Install(Box<dyn NoiseSuppressor>),
    SetVad(VadConfig),
    SetLimiter(Option<LimiterConfig>),
    SetCrossfade(CrossfadeConfig),
    SetStreamDelay(i32),
    SetFront(Front),
    #[cfg(feature = "webrtc-apm")]
    SetAgc(Option<Apm>),
}

enum Front {
    None,
    HighPass(HighPass),
    #[cfg(feature = "webrtc-apm")]
    Apm(Apm),
}

type Garbage = Box<dyn Any + Send>;

fn build_front(
    high_pass: bool,
    echo_cancellation: bool,
    delay_ms: i32,
) -> Result<Front, EngineError> {
    // AEC3 needs the APM (which then also runs its own high-pass). Without
    // AEC, a Rust high-pass avoids the APM's band-split filter bank: no
    // added delay and no crossover dips at 8 and 16 kHz.
    if echo_cancellation {
        #[cfg(feature = "webrtc-apm")]
        {
            let mut apm = Apm::new(ApmConfig {
                echo_cancellation: true,
                high_pass,
                ..Default::default()
            });
            apm.set_stream_delay_ms(delay_ms);
            return Ok(Front::Apm(apm));
        }
        #[cfg(not(feature = "webrtc-apm"))]
        {
            let _ = delay_ms;
            return Err(EngineError::ApmUnavailable("echo cancellation"));
        }
    }
    Ok(if high_pass {
        Front::HighPass(HighPass::new(SAMPLE_RATE as f32, 80.0))
    } else {
        Front::None
    })
}

#[cfg(feature = "webrtc-apm")]
fn build_agc(on: bool) -> Option<Apm> {
    on.then(|| {
        Apm::new(ApmConfig {
            gain_control: true,
            ..Default::default()
        })
    })
}

#[derive(Default)]
struct StatsInner {
    speech_probability: AtomicU32,
    voice_active: AtomicBool,
    input_dbfs: AtomicU32,
    output_dbfs: AtomicU32,
    model: AtomicU32,
    switching: AtomicBool,
    latency_samples: AtomicU32,
    frames: AtomicU64,
    render_frames: AtomicU64,
    render_dropped_samples: AtomicU64,
    /// Echo statistics; NaN (or `i32::MIN` for the delay) when unknown.
    echo_erl_db: AtomicU32,
    echo_erle_db: AtomicU32,
    echo_delay_ms: AtomicI32,
    echo_residual_likelihood: AtomicU32,
}

/// Echo canceller statistics, the same figures WebRTC reports in `getStats`.
/// All `None` while echo cancellation is off or before AEC3 has converged.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct EchoSnapshot {
    /// Echo return loss: how much quieter the echo is than the far end, dB.
    pub erl_db: Option<f32>,
    /// Echo return loss enhancement: how much the canceller removed, dB.
    pub erle_db: Option<f32>,
    /// Delay AEC3 estimated between playback and its echo, ms.
    pub delay_ms: Option<i32>,
    /// Likelihood (0..1) that echo is still audible in the output.
    pub residual_echo_likelihood: Option<f32>,
}

/// Lock-free view of the engine's latest state, for UI threads.
#[derive(Clone)]
pub struct EngineStats(Arc<StatsInner>);

#[derive(Clone, Copy, Debug)]
pub struct StatsSnapshot {
    pub speech_probability: f32,
    pub voice_active: bool,
    pub input_dbfs: f32,
    pub output_dbfs: f32,
    pub model: NsModel,
    pub switching: bool,
    pub latency_samples: usize,
    pub frames: u64,
    pub render_frames: u64,
    pub render_dropped_samples: u64,
    pub echo: EchoSnapshot,
}

impl EngineStats {
    pub fn snapshot(&self) -> StatsSnapshot {
        let s = &self.0;
        let f = |a: &AtomicU32| f32::from_bits(a.load(Ordering::Relaxed));
        let opt = |a: &AtomicU32| Some(f(a)).filter(|v| v.is_finite());
        let delay = s.echo_delay_ms.load(Ordering::Relaxed);
        StatsSnapshot {
            speech_probability: f(&s.speech_probability),
            voice_active: s.voice_active.load(Ordering::Relaxed),
            input_dbfs: f(&s.input_dbfs),
            output_dbfs: f(&s.output_dbfs),
            model: NsModel::ALL[s.model.load(Ordering::Relaxed) as usize % NsModel::ALL.len()],
            switching: s.switching.load(Ordering::Relaxed),
            latency_samples: s.latency_samples.load(Ordering::Relaxed) as usize,
            frames: s.frames.load(Ordering::Relaxed),
            render_frames: s.render_frames.load(Ordering::Relaxed),
            render_dropped_samples: s.render_dropped_samples.load(Ordering::Relaxed),
            echo: EchoSnapshot {
                erl_db: opt(&s.echo_erl_db),
                erle_db: opt(&s.echo_erle_db),
                delay_ms: (delay != i32::MIN).then_some(delay),
                residual_echo_likelihood: opt(&s.echo_residual_likelihood),
            },
        }
    }
}

/// Playback-thread handle: feeds the far-end (echo reference) signal.
pub struct RenderSink {
    tx: Producer<f32>,
    stats: Arc<StatsInner>,
}

impl RenderSink {
    /// Queues 48 kHz mono samples that are being played, in any chunk size.
    /// Never blocks; if the engine has stopped draining, samples are dropped
    /// and counted.
    pub fn push(&mut self, samples: &[f32]) {
        if self.tx.slots() < samples.len() {
            self.stats
                .render_dropped_samples
                .fetch_add(samples.len() as u64, Ordering::Relaxed);
            return;
        }
        if let Ok(chunk) = self.tx.write_chunk_uninit(samples.len()) {
            chunk.fill_from_iter(samples.iter().copied());
        }
    }
}

/// Control-side handle: switches models and toggles processing stages
/// without stopping the audio thread.
pub struct EngineController {
    tx: Producer<Command>,
    garbage: Consumer<Garbage>,
    high_pass: bool,
    echo_cancellation: bool,
    stream_delay_ms: i32,
    ns_options: NsOptions,
}

impl EngineController {
    fn send(&mut self, cmd: Command) -> Result<(), EngineError> {
        self.collect_garbage();
        self.tx.push(cmd).map_err(|_| EngineError::QueueFull)
    }

    /// Builds `model` on the calling thread, then hands it to the engine,
    /// which warms it up and crossfades to it.
    pub fn set_noise_model(&mut self, model: NsModel) -> Result<(), EngineError> {
        let ns = build_realtime(model, &self.ns_options)?;
        self.install_suppressor(ns)
    }

    /// Hands a prebuilt suppressor to the engine.
    pub fn install_suppressor(&mut self, ns: Box<dyn NoiseSuppressor>) -> Result<(), EngineError> {
        self.send(Command::Install(ns))
    }

    pub fn set_ns_options(&mut self, opts: NsOptions) {
        self.ns_options = opts;
    }

    pub fn set_echo_cancellation(&mut self, on: bool) -> Result<(), EngineError> {
        self.echo_cancellation = on;
        let front = build_front(self.high_pass, on, self.stream_delay_ms)?;
        self.send(Command::SetFront(front))
    }

    pub fn set_high_pass(&mut self, on: bool) -> Result<(), EngineError> {
        self.high_pass = on;
        let front = build_front(on, self.echo_cancellation, self.stream_delay_ms)?;
        self.send(Command::SetFront(front))
    }

    pub fn set_auto_gain(&mut self, on: bool) -> Result<(), EngineError> {
        #[cfg(feature = "webrtc-apm")]
        {
            self.send(Command::SetAgc(build_agc(on)))
        }
        #[cfg(not(feature = "webrtc-apm"))]
        {
            if on {
                Err(EngineError::ApmUnavailable("automatic gain control"))
            } else {
                Ok(())
            }
        }
    }

    pub fn set_vad(&mut self, vad: VadConfig) -> Result<(), EngineError> {
        self.send(Command::SetVad(vad))
    }

    pub fn set_limiter(&mut self, limiter: Option<LimiterConfig>) -> Result<(), EngineError> {
        self.send(Command::SetLimiter(limiter))
    }

    pub fn set_crossfade(&mut self, crossfade: CrossfadeConfig) -> Result<(), EngineError> {
        self.send(Command::SetCrossfade(crossfade))
    }

    pub fn set_stream_delay_ms(&mut self, ms: i32) -> Result<(), EngineError> {
        self.stream_delay_ms = ms;
        self.send(Command::SetStreamDelay(ms))
    }

    /// Frees models and APM instances the engine has finished with.
    /// Called automatically by every command; returns how many were freed.
    pub fn collect_garbage(&mut self) -> usize {
        let mut n = 0;
        while let Ok(g) = self.garbage.pop() {
            drop(g);
            n += 1;
        }
        n
    }
}

pub struct VoiceEngine {
    front: Front,
    #[cfg(feature = "webrtc-apm")]
    agc: Option<Apm>,
    agc_before_ns: bool,
    ns: SuppressorSlot,
    limiter: Option<Limiter>,
    detector: SpeechDetector,
    gate: Gate,
    stream_delay_ms: i32,
    render_rx: Consumer<f32>,
    render_tx: Option<Producer<f32>>,
    render_frame: Frame,
    cmd_rx: Consumer<Command>,
    cmd_tx: Option<Producer<Command>>,
    garbage_tx: Producer<Garbage>,
    garbage_rx: Option<Consumer<Garbage>>,
    stats: Arc<StatsInner>,
    controller_seed: (bool, bool, i32, NsOptions),
    /// Frames until the echo statistics are published again.
    echo_countdown: u32,
}

impl VoiceEngine {
    /// Builds the engine and its initial model (blocking; do it before the
    /// audio stream starts or on a control thread).
    pub fn new(config: EngineConfig) -> Result<Self, EngineError> {
        let front = build_front(
            config.high_pass,
            config.echo_cancellation,
            config.stream_delay_ms,
        )?;
        #[cfg(not(feature = "webrtc-apm"))]
        if config.auto_gain {
            log::warn!("flux-audio: automatic gain control needs the webrtc-apm feature; disabled");
        }
        let ns = match build_realtime(config.noise_model, &config.ns_options) {
            Ok(ns) => ns,
            Err(e) => match config.fallback_model.filter(|&m| m != config.noise_model) {
                Some(fallback) => {
                    log::warn!(
                        "flux-audio: {} unavailable ({e}); using {}",
                        config.noise_model,
                        fallback
                    );
                    build_realtime(fallback, &config.ns_options)?
                }
                None => return Err(e),
            },
        };
        let render_cap = (config.render_queue_ms.max(20) as usize * SAMPLE_RATE as usize / 1000)
            .max(FRAME_SIZE * 2);
        let (render_tx, render_rx) = RingBuffer::new(render_cap);
        let (cmd_tx, cmd_rx) = RingBuffer::new(32);
        let (garbage_tx, garbage_rx) = RingBuffer::new(64);
        let stats = Arc::new(StatsInner::default());
        let engine = Self {
            front,
            #[cfg(feature = "webrtc-apm")]
            agc: build_agc(config.auto_gain),
            agc_before_ns: config.agc_before_ns,
            ns: SuppressorSlot::new(ns, config.crossfade),
            limiter: config.limiter.map(Limiter::new),
            detector: SpeechDetector::new(config.vad),
            gate: Gate::default(),
            stream_delay_ms: config.stream_delay_ms,
            render_rx,
            render_tx: Some(render_tx),
            render_frame: [0.0; FRAME_SIZE],
            cmd_rx,
            cmd_tx: Some(cmd_tx),
            garbage_tx,
            garbage_rx: Some(garbage_rx),
            stats,
            echo_countdown: ECHO_STATS_INTERVAL,
            controller_seed: (
                config.high_pass,
                config.echo_cancellation,
                config.stream_delay_ms,
                config.ns_options.clone(),
            ),
        };
        engine.publish_static();
        Ok(engine)
    }

    /// The playback-side handle (available once).
    pub fn render_sink(&mut self) -> Option<RenderSink> {
        self.render_tx.take().map(|tx| RenderSink {
            tx,
            stats: self.stats.clone(),
        })
    }

    /// The control-side handle (available once).
    pub fn controller(&mut self) -> Option<EngineController> {
        let tx = self.cmd_tx.take()?;
        let garbage = self.garbage_rx.take()?;
        let (high_pass, echo_cancellation, stream_delay_ms, ns_options) =
            self.controller_seed.clone();
        Some(EngineController {
            tx,
            garbage,
            high_pass,
            echo_cancellation,
            stream_delay_ms,
            ns_options,
        })
    }

    pub fn stats(&self) -> EngineStats {
        EngineStats(self.stats.clone())
    }

    /// Total algorithmic latency of the capture chain, in samples.
    pub fn latency_samples(&self) -> usize {
        let front = match self.front {
            #[cfg(feature = "webrtc-apm")]
            Front::Apm(_) => AEC_FRONT_LATENCY,
            _ => 0,
        };
        #[cfg(feature = "webrtc-apm")]
        let agc = if self.agc.is_some() { AGC_LATENCY } else { 0 };
        #[cfg(not(feature = "webrtc-apm"))]
        let agc = 0;
        front + self.ns.latency_samples() + agc
    }

    pub fn noise_model(&self) -> NsModel {
        self.ns.active_model()
    }

    /// The speech detector's model ("silero", "rnnoise" or "energy").
    pub fn vad_backend(&self) -> &'static str {
        self.detector.backend()
    }

    /// Switches model synchronously: builds it on this thread (can take
    /// hundreds of ms), then warms up and crossfades during the next frames.
    /// Real-time callers should use [`EngineController::set_noise_model`].
    pub fn set_noise_model(&mut self, model: NsModel, opts: &NsOptions) -> Result<(), EngineError> {
        let ns = build_realtime(model, opts)?;
        self.ns.install(ns);
        Ok(())
    }

    /// Installs a prebuilt suppressor (warm-up + crossfade).
    pub fn install_suppressor(&mut self, ns: Box<dyn NoiseSuppressor>) {
        self.ns.install(ns);
    }

    /// Feeds one far-end frame directly (single-threaded use, e.g. tests
    /// and offline processing). Must precede the capture frame it echoes in.
    pub fn push_render(&mut self, frame: &Frame) {
        let _ftz = FlushDenormals::new();
        let mut f = *frame;
        sanitize(&mut f);
        self.process_render_frame(&f);
    }

    fn process_render_frame(&mut self, frame: &Frame) {
        #[cfg(feature = "webrtc-apm")]
        if let Front::Apm(apm) = &mut self.front {
            if apm.config().echo_cancellation {
                apm.process_render(frame);
            }
        }
        #[cfg(not(feature = "webrtc-apm"))]
        let _ = frame;
        self.stats.render_frames.fetch_add(1, Ordering::Relaxed);
    }

    fn drain_render(&mut self) {
        while self.render_rx.slots() >= FRAME_SIZE {
            let Ok(chunk) = self.render_rx.read_chunk(FRAME_SIZE) else {
                break;
            };
            let (a, b) = chunk.as_slices();
            self.render_frame[..a.len()].copy_from_slice(a);
            self.render_frame[a.len()..].copy_from_slice(b);
            chunk.commit_all();
            let mut f = self.render_frame;
            sanitize(&mut f);
            self.process_render_frame(&f);
        }
    }

    fn dispose(&mut self, g: Garbage) {
        // If the control side is not collecting, freeing here is the only
        // option left; it should not happen in a running app.
        if let Err(rtrb::PushError::Full(g)) = self.garbage_tx.push(g) {
            drop(g);
        }
    }

    fn drain_commands(&mut self) {
        while let Ok(cmd) = self.cmd_rx.pop() {
            match cmd {
                Command::Install(ns) => self.ns.install(ns),
                Command::SetVad(v) => self.detector.set_config(v),
                Command::SetLimiter(l) => {
                    let old = std::mem::replace(&mut self.limiter, l.map(Limiter::new));
                    if let Some(old) = old {
                        self.dispose(Box::new(old));
                    }
                }
                Command::SetCrossfade(c) => self.ns.set_crossfade(c),
                Command::SetStreamDelay(ms) => {
                    self.stream_delay_ms = ms;
                    #[cfg(feature = "webrtc-apm")]
                    if let Front::Apm(apm) = &mut self.front {
                        apm.set_stream_delay_ms(ms);
                    }
                }
                Command::SetFront(front) => {
                    let old = std::mem::replace(&mut self.front, front);
                    #[cfg(feature = "webrtc-apm")]
                    if let Front::Apm(apm) = &mut self.front {
                        apm.set_stream_delay_ms(self.stream_delay_ms);
                    }
                    self.dispose(Box::new(SendFront(old)));
                }
                #[cfg(feature = "webrtc-apm")]
                Command::SetAgc(agc) => {
                    if let Some(old) = std::mem::replace(&mut self.agc, agc) {
                        self.dispose(Box::new(old));
                    }
                }
            }
        }
        while let Some(old) = self.ns.take_retired() {
            self.dispose(Box::new(SendSuppressor(old)));
        }
    }

    /// Processes one 10 ms capture frame in place.
    pub fn process_capture(&mut self, frame: &mut Frame) -> CaptureStats {
        let _ftz = FlushDenormals::new();
        self.drain_commands();
        self.drain_render();
        sanitize(frame);
        let input_dbfs = power_db(frame);

        match &mut self.front {
            Front::None => {}
            Front::HighPass(h) => h.process(frame),
            #[cfg(feature = "webrtc-apm")]
            Front::Apm(apm) => apm.process_capture(frame),
        }

        #[cfg(feature = "webrtc-apm")]
        if self.agc_before_ns {
            if let Some(agc) = &mut self.agc {
                agc.process_capture(frame);
            }
        }
        self.ns.process(frame);
        #[cfg(feature = "webrtc-apm")]
        if !self.agc_before_ns {
            if let Some(agc) = &mut self.agc {
                agc.process_capture(frame);
            }
        }
        if let Some(l) = &mut self.limiter {
            l.process(frame);
        }
        // Speech is judged on what would be sent.
        let speech_probability = self.detector.process(frame);
        let voice_active = self.detector.is_active();
        let vad_cfg = self.detector.config();
        if vad_cfg.gate {
            self.gate.apply(frame, voice_active, &vad_cfg);
        }
        let output_dbfs = power_db(frame);
        self.echo_countdown = self.echo_countdown.saturating_sub(1);
        if self.echo_countdown == 0 {
            self.echo_countdown = ECHO_STATS_INTERVAL;
            self.publish_echo();
        }

        let stats = CaptureStats {
            speech_probability,
            voice_active,
            input_dbfs,
            output_dbfs,
            model: self.ns.active_model(),
            switching: self.ns.is_switching(),
            latency_samples: self.latency_samples(),
        };
        self.publish(&stats);
        stats
    }

    fn publish_static(&self) {
        let s = &self.stats;
        s.model
            .store(model_index(self.ns.active_model()), Ordering::Relaxed);
        s.latency_samples
            .store(self.latency_samples() as u32, Ordering::Relaxed);
        s.input_dbfs.store((-150f32).to_bits(), Ordering::Relaxed);
        s.output_dbfs.store((-150f32).to_bits(), Ordering::Relaxed);
        self.store_echo(EchoSnapshot::default());
    }

    /// Reads AEC3's statistics (a short lock inside WebRTC, so only every
    /// [`ECHO_STATS_INTERVAL`] frames) and publishes them.
    fn publish_echo(&mut self) {
        #[cfg(feature = "webrtc-apm")]
        let echo = match &mut self.front {
            Front::Apm(apm) if apm.config().echo_cancellation => {
                let e = apm.echo_stats();
                EchoSnapshot {
                    erl_db: e.echo_return_loss_db.map(|v| v as f32),
                    erle_db: e.echo_return_loss_enhancement_db.map(|v| v as f32),
                    delay_ms: e.delay_ms,
                    residual_echo_likelihood: e.residual_echo_likelihood.map(|v| v as f32),
                }
            }
            _ => EchoSnapshot::default(),
        };
        #[cfg(not(feature = "webrtc-apm"))]
        let echo = EchoSnapshot::default();
        self.store_echo(echo);
    }

    fn store_echo(&self, echo: EchoSnapshot) {
        let s = &self.stats;
        let bits = |v: Option<f32>| v.unwrap_or(f32::NAN).to_bits();
        s.echo_erl_db.store(bits(echo.erl_db), Ordering::Relaxed);
        s.echo_erle_db.store(bits(echo.erle_db), Ordering::Relaxed);
        s.echo_residual_likelihood
            .store(bits(echo.residual_echo_likelihood), Ordering::Relaxed);
        s.echo_delay_ms
            .store(echo.delay_ms.unwrap_or(i32::MIN), Ordering::Relaxed);
    }

    fn publish(&self, st: &CaptureStats) {
        let s = &self.stats;
        s.speech_probability
            .store(st.speech_probability.to_bits(), Ordering::Relaxed);
        s.voice_active.store(st.voice_active, Ordering::Relaxed);
        s.input_dbfs
            .store(st.input_dbfs.to_bits(), Ordering::Relaxed);
        s.output_dbfs
            .store(st.output_dbfs.to_bits(), Ordering::Relaxed);
        s.model.store(model_index(st.model), Ordering::Relaxed);
        s.switching.store(st.switching, Ordering::Relaxed);
        s.latency_samples
            .store(st.latency_samples as u32, Ordering::Relaxed);
        s.frames.fetch_add(1, Ordering::Relaxed);
    }
}

fn model_index(m: NsModel) -> u32 {
    NsModel::ALL.iter().position(|&x| x == m).unwrap_or(0) as u32
}

/// Wrappers so retired pieces can travel through the `Any + Send` queue.
struct SendSuppressor(#[allow(dead_code)] Box<dyn NoiseSuppressor>);
struct SendFront(#[allow(dead_code)] Front);
