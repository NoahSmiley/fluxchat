//! The audio runtime: devices, the capture thread and the playout mixer,
//! running while a call or the mic test needs them.
//!
//! Threads:
//! * the device thread owns the device streams (cpal streams are not `Send`
//!   on every platform): it opens, switches and re-opens them, follows the
//!   system default device, falls back when a chosen device disappears, and
//!   keeps the echo canceller's delay hint current;
//! * the capture thread owns the [`VoiceEngine`] (see [`crate::capture`]);
//! * the playout thread mixes and renders ahead of each output callback
//!   (see [`crate::playout`]);
//! * the OS audio threads run the device callbacks ([`crate::backend`]),
//!   which only copy samples.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread::{JoinHandle, Thread};
use std::time::{Duration, Instant};

use flux_audio::ns::{NoiseSuppressor, NsOptions};
use flux_audio::{EngineConfig, EngineController, EngineStats, NsModel, VadConfig, VoiceEngine};
use livekit::webrtc::audio_source::native::NativeAudioSource;
use parking_lot::Mutex;
use rtrb::{Producer, RingBuffer};
use serde::Serialize;

use crate::backend::{
    AudioBackend, AudioError, DeviceList, FaultCallback, InputHandler, OpenStream, OutputHandler,
    StreamFault, StreamFormat,
};
use crate::capture::{self, CaptureCmd, CaptureShared, InputLink};
use crate::playout::{PlayoutConfig, PlayoutShared, SourceKind};
use crate::VoiceError;

/// What the runtime starts with; everything can change while it runs.
#[derive(Clone, Debug)]
pub struct AudioConfig {
    pub input_device: Option<String>,
    pub output_device: Option<String>,
    pub noise_model: NsModel,
    pub ns_options: NsOptions,
    pub echo_cancellation: bool,
    pub auto_gain: bool,
    pub vad: VadConfig,
    /// Transmit only while speaking (with pre-roll; see [`crate::capture`]).
    pub voice_gating: bool,
    pub mic_gain: f32,
    pub master_volume: f32,
    pub playout: PlayoutConfig,
}

impl Default for AudioConfig {
    fn default() -> Self {
        Self {
            input_device: None,
            output_device: None,
            noise_model: flux_audio::engine::default_model(),
            ns_options: NsOptions::default(),
            echo_cancellation: true,
            auto_gain: true,
            vad: VadConfig::default(),
            voice_gating: false,
            mic_gain: 1.0,
            master_volume: 1.0,
            playout: PlayoutConfig::default(),
        }
    }
}

/// Device state as last seen by the device thread.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStatus {
    pub input: Option<StreamFormat>,
    pub output: Option<StreamFormat>,
    pub input_error: Option<String>,
    pub output_error: Option<String>,
    /// The chosen device is missing, so the system default is in use.
    pub input_fallback: bool,
    pub output_fallback: bool,
    /// Delay hint given to AEC3 (output + input device latency), ms.
    pub aec_delay_ms: i32,
}

/// Notifications from the device thread.
#[derive(Clone, Debug)]
pub enum DeviceNotice {
    /// The device list or the streams in use changed.
    Changed {
        devices: DeviceList,
        status: DeviceStatus,
    },
}

pub type DeviceNotify = Arc<dyn Fn(DeviceNotice) + Send + Sync>;

enum DeviceCmd {
    SetInput(Option<String>),
    SetOutput(Option<String>),
    Fault {
        output: bool,
        generation: u64,
        fault: StreamFault,
    },
    Shutdown,
}

pub struct AudioRuntime {
    controller: Mutex<EngineController>,
    ns_options: Mutex<NsOptions>,
    engine_stats: EngineStats,
    vad_backend: &'static str,
    pub(crate) capture: Arc<CaptureShared>,
    capture_tx: Mutex<Option<Sender<CaptureCmd>>>,
    capture_thread: Mutex<Option<JoinHandle<VoiceEngine>>>,
    pub(crate) playout: Arc<PlayoutShared>,
    playout_thread: Mutex<Option<JoinHandle<()>>>,
    device_tx: Sender<DeviceCmd>,
    device_thread: Mutex<Option<JoinHandle<()>>>,
    status: Arc<Mutex<DeviceStatus>>,
    loopback: Mutex<Option<u64>>,
    /// This runtime's playout pulls libwebrtc's remote audio on the
    /// device clock (only one runtime in the process can).
    pulls_remote: bool,
}

/// The engine a runtime with `config` runs.
fn engine_config(config: &AudioConfig) -> EngineConfig {
    EngineConfig {
        echo_cancellation: config.echo_cancellation,
        auto_gain: config.auto_gain,
        noise_model: config.noise_model,
        ns_options: config.ns_options.clone(),
        vad: config.vad,
        ..Default::default()
    }
}

/// Builds the noise model a runtime started with `config` would build (the
/// light model when the chosen one's weights are missing), to hand to
/// [`AudioRuntime::start`] as `kept`. Blocking: up to a few hundred ms.
pub fn build_noise_model(config: &AudioConfig) -> Result<Box<dyn NoiseSuppressor>, VoiceError> {
    Ok(VoiceEngine::build_model(&engine_config(config))?)
}

impl AudioRuntime {
    /// Builds the engine, then starts the threads and opens the devices.
    /// Building the noise model can take a few hundred ms; `kept`, a model
    /// built ahead ([`build_noise_model`]) or one a previous runtime handed
    /// back from [`AudioRuntime::shutdown`], is used instead when given. Call
    /// off the UI thread.
    pub fn start(
        backend: Arc<dyn AudioBackend>,
        config: &AudioConfig,
        notify: DeviceNotify,
        kept: Option<Box<dyn NoiseSuppressor>>,
    ) -> Result<Arc<Self>, VoiceError> {
        let engine_config = engine_config(config);
        let mut engine = match kept {
            Some(ns) => VoiceEngine::with_suppressor(engine_config, ns),
            None => VoiceEngine::new(engine_config)?,
        };
        let controller = engine.controller().expect("fresh engine");
        let render_sink = engine.render_sink().expect("fresh engine");
        let engine_stats = engine.stats();
        let vad_backend = engine.vad_backend();

        let playout = PlayoutShared::new(config.playout, crate::RATE);
        playout.set_render_sink(Some(render_sink));
        playout.params.set_master_volume(config.master_volume);
        let playout_thread = playout
            .spawn_worker()
            .map_err(|e| VoiceError::Audio(format!("cannot start the playout thread: {e}")))?;

        let capture = Arc::new(CaptureShared::default());
        capture
            .mic_gain
            .store(config.mic_gain.to_bits(), Ordering::Relaxed);
        capture.gating.store(config.voice_gating, Ordering::Relaxed);
        let (capture_tx, capture_rx) = mpsc::channel();
        let capture_thread = std::thread::Builder::new()
            .name("flux-voice-capture".into())
            .spawn({
                let capture = capture.clone();
                move || capture::run(engine, capture, capture_rx)
            })
            .map_err(|e| VoiceError::Audio(format!("cannot start the capture thread: {e}")))?;
        let worker = capture_thread.thread().clone();

        // Remote audio on the output device's clock: this playout pulls
        // every NetEq just before it mixes. Another runtime in the process
        // may already hold the clock (the headless harness runs two). Claimed
        // after everything that can fail, so `shutdown` always releases it.
        let pulls_remote = crate::device_clock_pull() && webrtc_sys::flux::claim_playout_clock();
        if pulls_remote {
            playout.set_puller(Some(Box::new(webrtc_sys::flux::pull_playout)));
        }

        let status = Arc::new(Mutex::new(DeviceStatus::default()));
        let (device_tx, device_rx) = mpsc::channel();
        let rt = Arc::new(Self {
            controller: Mutex::new(controller),
            ns_options: Mutex::new(config.ns_options.clone()),
            engine_stats,
            vad_backend,
            capture: capture.clone(),
            capture_tx: Mutex::new(Some(capture_tx.clone())),
            capture_thread: Mutex::new(Some(capture_thread)),
            playout: playout.clone(),
            playout_thread: Mutex::new(Some(playout_thread)),
            device_tx: device_tx.clone(),
            device_thread: Mutex::new(None),
            status: status.clone(),
            loopback: Mutex::new(None),
            pulls_remote,
        });

        // Streams are created, run and dropped on the device thread. The
        // devices are open before this returns, so a call starts with audio.
        let (ready_tx, ready_rx) = mpsc::sync_channel::<()>(1);
        let want_in = config.input_device.clone();
        let want_out = config.output_device.clone();
        let runtime = Arc::downgrade(&rt);
        let device_thread = std::thread::Builder::new()
            .name("flux-voice-devices".into())
            .spawn(move || {
                let mut devices = DeviceLoop {
                    backend,
                    playout,
                    capture,
                    capture_tx,
                    worker,
                    status,
                    notify,
                    fault_tx: device_tx,
                    want_in,
                    want_out,
                    input: None,
                    output: None,
                    generation: 0,
                    last_list: DeviceList::default(),
                    runtime,
                };
                devices.open_output();
                devices.open_input();
                devices.publish_status(true);
                let _ = ready_tx.send(());
                devices.run(device_rx);
            })
            .map_err(|e| VoiceError::Audio(format!("cannot start the device thread: {e}")))?;
        *rt.device_thread.lock() = Some(device_thread);
        let _ = ready_rx.recv();
        Ok(rt)
    }

    fn capture_cmd(&self, cmd: CaptureCmd) {
        if let Some(tx) = self.capture_tx.lock().as_ref() {
            let _ = tx.send(cmd);
        }
        if let Some(t) = self.capture_thread.lock().as_ref() {
            t.thread().unpark();
        }
    }

    pub fn set_input_device(&self, id: Option<String>) {
        let _ = self.device_tx.send(DeviceCmd::SetInput(id));
    }

    pub fn set_output_device(&self, id: Option<String>) {
        let _ = self.device_tx.send(DeviceCmd::SetOutput(id));
    }

    pub fn set_ns_options(&self, opts: NsOptions) {
        *self.ns_options.lock() = opts;
    }

    /// Builds the model on the calling thread (up to a few hundred ms), then
    /// hands it to the engine, which warms it up while the current model
    /// plays and crossfades to it once it has settled.
    pub fn set_noise_model(&self, model: NsModel) -> Result<(), VoiceError> {
        let opts = self.ns_options.lock().clone();
        let ns = model.build(&opts).map_err(flux_audio::EngineError::from)?;
        self.controller.lock().install_suppressor(ns)?;
        Ok(())
    }

    /// As [`Self::set_noise_model`], when the current model cannot keep up:
    /// `model` is heard after the shortest warm-up (200 ms) instead of once
    /// it has settled, so the two do not run side by side for seconds.
    pub fn replace_noise_model(&self, model: NsModel) -> Result<(), VoiceError> {
        let opts = self.ns_options.lock().clone();
        let ns = model.build(&opts).map_err(flux_audio::EngineError::from)?;
        self.controller.lock().replace_suppressor(ns)?;
        Ok(())
    }

    pub fn set_echo_cancellation(&self, on: bool) -> Result<(), VoiceError> {
        Ok(self.controller.lock().set_echo_cancellation(on)?)
    }

    pub fn set_auto_gain(&self, on: bool) -> Result<(), VoiceError> {
        Ok(self.controller.lock().set_auto_gain(on)?)
    }

    pub fn set_vad(&self, vad: VadConfig) -> Result<(), VoiceError> {
        Ok(self.controller.lock().set_vad(vad)?)
    }

    /// Transmit only while speaking.
    pub fn set_voice_gating(&self, on: bool) {
        self.capture.gating.store(on, Ordering::Relaxed);
    }

    pub fn set_mic_gain(&self, gain: f32) {
        self.capture
            .mic_gain
            .store(gain.clamp(0.0, 4.0).to_bits(), Ordering::Relaxed);
    }

    pub fn set_master_volume(&self, volume: f32) {
        self.playout.params.set_master_volume(volume);
    }

    pub fn set_deafened(&self, on: bool) {
        self.playout.params.set_deafened(on);
    }

    /// Unmuted: the microphone is sent. Muted: silence is sent.
    pub fn set_transmit(&self, on: bool) {
        self.capture.transmit.store(on, Ordering::Relaxed);
    }

    pub fn set_publisher(&self, source: Option<NativeAudioSource>) {
        self.capture_cmd(CaptureCmd::Publisher(source));
    }

    /// The mic test: plays the processed microphone back.
    pub fn set_loopback(&self, on: bool) {
        let mut current = self.loopback.lock();
        match (on, *current) {
            (true, None) => {
                let gain = Arc::new(AtomicU32::new(1f32.to_bits()));
                let (id, tx) = self.playout.add_source(SourceKind::Loopback, gain);
                self.capture_cmd(CaptureCmd::Loopback(Some(tx)));
                *current = Some(id);
            }
            (false, Some(id)) => {
                self.capture_cmd(CaptureCmd::Loopback(None));
                self.playout.remove_source(id);
                *current = None;
            }
            _ => {}
        }
    }

    /// Copies every frame as sent into `tx` (48 kHz mono), for measurement.
    pub fn set_tap(&self, tx: Option<Producer<f32>>) {
        self.capture_cmd(CaptureCmd::Tap(tx));
    }

    /// Copies every processed frame before the gate into `tx`.
    pub(crate) fn set_ungated_tap(&self, tap: Option<crate::capture::GateTap>) {
        self.capture_cmd(CaptureCmd::TapUngated(tap));
    }

    /// The engine's speech detector ("silero" or "rnnoise").
    pub fn vad_backend(&self) -> &'static str {
        self.vad_backend
    }

    /// A playout source for one remote track; returns its id and the
    /// producer the track's decoded audio goes into.
    pub fn add_remote_source(&self, gain: Arc<AtomicU32>) -> (u64, Producer<f32>) {
        self.playout.add_source(SourceKind::Remote, gain)
    }

    /// Whether remote tracks should be handed to the playout as pulled
    /// sources ([`AudioRuntime::add_pulled_source`]).
    pub fn pulls_remote(&self) -> bool {
        self.pulls_remote
    }

    /// A remote track the playout pulls on the device clock.
    pub(crate) fn add_pulled_source(
        &self,
        gain: Arc<AtomicU32>,
        source: Box<dyn crate::playout::PulledSource>,
    ) -> u64 {
        self.playout.add_pulled_source(gain, source)
    }

    pub fn remove_source(&self, id: u64) {
        self.playout.remove_source(id);
    }

    pub fn engine_stats(&self) -> EngineStats {
        self.engine_stats.clone()
    }

    pub fn device_status(&self) -> DeviceStatus {
        self.status.lock().clone()
    }

    /// Stops the devices and the threads. Returns the engine's noise model,
    /// back in its built state, for the next runtime (the first call after
    /// the runtime stopped; `None` after that).
    pub fn shutdown(&self) -> Option<Box<dyn NoiseSuppressor>> {
        let _ = self.device_tx.send(DeviceCmd::Shutdown);
        if let Some(t) = self.device_thread.lock().take() {
            let _ = t.join();
        }
        self.capture_tx.lock().take();
        let mut model = None;
        if let Some(t) = self.capture_thread.lock().take() {
            t.thread().unpark();
            if let Ok(engine) = t.join() {
                model = Some(engine.into_suppressor());
            }
        }
        self.playout.stop_worker();
        if let Some(t) = self.playout_thread.lock().take() {
            let _ = t.join();
            if self.pulls_remote {
                // libwebrtc's own timer takes remote audio back.
                webrtc_sys::flux::release_playout_clock();
            }
        }
        model
    }
}

impl Drop for AudioRuntime {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct DeviceLoop {
    backend: Arc<dyn AudioBackend>,
    playout: Arc<PlayoutShared>,
    capture: Arc<CaptureShared>,
    capture_tx: Sender<CaptureCmd>,
    worker: Thread,
    status: Arc<Mutex<DeviceStatus>>,
    notify: DeviceNotify,
    fault_tx: Sender<DeviceCmd>,
    want_in: Option<String>,
    want_out: Option<String>,
    input: Option<(OpenStream, u64)>,
    output: Option<(OpenStream, u64)>,
    generation: u64,
    last_list: DeviceList,
    runtime: std::sync::Weak<AudioRuntime>,
}

const TICK: Duration = Duration::from_millis(500);
const POLL_DEVICES_EVERY: u32 = 4;

impl DeviceLoop {
    fn run(mut self, rx: mpsc::Receiver<DeviceCmd>) {
        let mut ticks = 0u32;
        let mut next_tick = Instant::now() + TICK;
        loop {
            let timeout = next_tick.saturating_duration_since(Instant::now());
            match rx.recv_timeout(timeout) {
                Ok(DeviceCmd::SetInput(id)) => {
                    if id != self.want_in || self.input.is_none() {
                        self.want_in = id;
                        self.open_input();
                        self.publish_status(true);
                    }
                }
                Ok(DeviceCmd::SetOutput(id)) => {
                    if id != self.want_out || self.output.is_none() {
                        self.want_out = id;
                        self.open_output();
                        self.publish_status(true);
                    }
                }
                Ok(DeviceCmd::Fault {
                    output,
                    generation,
                    fault,
                }) => self.on_fault(output, generation, fault),
                Ok(DeviceCmd::Shutdown) | Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => {
                    next_tick = Instant::now() + TICK;
                    ticks += 1;
                    self.update_aec_delay();
                    if ticks.is_multiple_of(POLL_DEVICES_EVERY) {
                        self.poll_devices();
                    }
                }
            }
        }
        // Stop the callbacks before the playout and capture state go away.
        self.output = None;
        self.playout.detach();
        self.input = None;
        let _ = self.capture_tx.send(CaptureCmd::Input(None));
    }

    fn next_generation(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    fn fault_callback(&self, output: bool, generation: u64) -> FaultCallback {
        let tx = self.fault_tx.clone();
        Arc::new(move |fault| {
            let _ = tx.send(DeviceCmd::Fault {
                output,
                generation,
                fault,
            });
        })
    }

    fn open_input(&mut self) {
        let generation = self.next_generation();
        let mut opened = self.try_open_input(self.want_in.clone(), generation);
        let mut fallback = false;
        if opened.is_err() && self.want_in.is_some() {
            opened = self.try_open_input(None, generation);
            fallback = true;
        }
        let mut st = self.status.lock();
        match opened {
            Ok((stream, rx, rate)) => {
                // Old stream off, new ring to the capture thread, then start.
                self.input = None;
                let _ = self
                    .capture_tx
                    .send(CaptureCmd::Input(Some(InputLink::new(rx, rate))));
                self.worker.unpark();
                if let Err(e) = stream.stream.play() {
                    st.input = None;
                    st.input_error = Some(e.to_string());
                    return;
                }
                log::info!(
                    "input: {} ({} Hz, {} ch)",
                    stream.format.device_name,
                    stream.format.sample_rate,
                    stream.format.channels
                );
                st.input = Some(stream.format.clone());
                st.input_error = None;
                st.input_fallback = fallback;
                self.input = Some((stream, generation));
            }
            Err(e) => {
                log::warn!("no input device: {e}");
                self.input = None;
                let _ = self.capture_tx.send(CaptureCmd::Input(None));
                st.input = None;
                st.input_error = Some(e.to_string());
            }
        }
    }

    fn try_open_input(
        &self,
        device: Option<String>,
        generation: u64,
    ) -> Result<(OpenStream, rtrb::Consumer<f32>, u32), AudioError> {
        let mut ring = None;
        let capture = self.capture.clone();
        let worker = self.worker.clone();
        let mut make = |fmt: &StreamFormat| {
            // 250 ms of device audio: the capture thread can stall that long
            // before anything is lost.
            let (tx, rx) = RingBuffer::new((fmt.sample_rate as usize / 4).max(4096));
            ring = Some((rx, fmt.sample_rate));
            InputHandler::new(tx, worker.clone(), capture.clone(), fmt.channels as usize)
        };
        let stream = self.backend.open_input(
            device.as_deref(),
            &mut make,
            self.fault_callback(false, generation),
        )?;
        let (rx, rate) = ring.ok_or_else(|| AudioError::Backend("stream without format".into()))?;
        Ok((stream, rx, rate))
    }

    fn open_output(&mut self) {
        let generation = self.next_generation();
        let mut opened = self.try_open_output(self.want_out.clone(), generation);
        let mut fallback = false;
        if opened.is_err() && self.want_out.is_some() {
            opened = self.try_open_output(None, generation);
            fallback = true;
        }
        let mut st = self.status.lock();
        match opened {
            Ok((stream, ring)) => {
                // Old stream off, the new one's ring to the playout, start.
                self.output = None;
                self.playout.detach();
                self.playout
                    .attach(stream.format.sample_rate, ring, stream.format.buffer_frames);
                if let Err(e) = stream.stream.play() {
                    st.output = None;
                    st.output_error = Some(e.to_string());
                    return;
                }
                log::info!(
                    "output: {} ({} Hz, {} ch)",
                    stream.format.device_name,
                    stream.format.sample_rate,
                    stream.format.channels
                );
                st.output = Some(stream.format.clone());
                st.output_error = None;
                st.output_fallback = fallback;
                self.output = Some((stream, generation));
            }
            Err(e) => {
                log::warn!("no output device: {e}");
                // Keep a working stream when switching to a broken device.
                if self.output.is_none() {
                    st.output = None;
                }
                st.output_error = Some(e.to_string());
            }
        }
    }

    fn try_open_output(
        &self,
        device: Option<String>,
        generation: u64,
    ) -> Result<(OpenStream, rtrb::Producer<f32>), AudioError> {
        let playout = self.playout.clone();
        let mut ring = None;
        let mut make = |fmt: &StreamFormat| {
            let (tx, rx) = PlayoutShared::device_ring(fmt.sample_rate);
            ring = Some(tx);
            OutputHandler::new(playout.clone(), rx, fmt.channels as usize)
        };
        let stream = self.backend.open_output(
            device.as_deref(),
            &mut make,
            self.fault_callback(true, generation),
        )?;
        let ring = ring.ok_or_else(|| AudioError::Backend("stream without format".into()))?;
        Ok((stream, ring))
    }

    fn on_fault(&mut self, output: bool, generation: u64, fault: StreamFault) {
        let current = if output { &self.output } else { &self.input };
        if current.as_ref().map(|(_, g)| *g) != Some(generation) {
            return;
        }
        match fault {
            StreamFault::DeviceLost | StreamFault::Invalidated => {
                log::warn!(
                    "{} stream {:?}; reopening",
                    if output { "output" } else { "input" },
                    fault
                );
                if output {
                    self.output = None;
                    self.playout.detach();
                    self.open_output();
                } else {
                    self.input = None;
                    self.open_input();
                }
                self.publish_status(true);
            }
            StreamFault::Xrun => {}
            StreamFault::Other(msg) => log::debug!("audio stream: {msg}"),
        }
    }

    /// Re-opens streams when the chosen device came back, or when following
    /// the system default and it moved; reports list changes.
    fn poll_devices(&mut self) {
        let list = self.backend.devices();
        let changed = list != self.last_list;
        let (want_in, want_out) = (self.want_in.clone(), self.want_out.clone());
        let current_in = self
            .status
            .lock()
            .input
            .as_ref()
            .map(|f| f.device_id.clone());
        let current_out = self
            .status
            .lock()
            .output
            .as_ref()
            .map(|f| f.device_id.clone());
        let target = |want: &Option<String>, devices: &[crate::backend::DeviceInfo]| match want {
            Some(id) if devices.iter().any(|d| &d.id == id) => Some(id.clone()),
            _ => devices.iter().find(|d| d.is_default).map(|d| d.id.clone()),
        };
        let mut reopened = false;
        if let Some(t) = target(&want_in, &list.inputs) {
            if current_in.as_deref() != Some(t.as_str()) {
                self.open_input();
                reopened = true;
            }
        }
        if let Some(t) = target(&want_out, &list.outputs) {
            if current_out.as_deref() != Some(t.as_str()) {
                self.open_output();
                reopened = true;
            }
        }
        self.last_list = list;
        if changed || reopened {
            self.publish_status(false);
        }
    }

    fn publish_status(&mut self, refresh_list: bool) {
        if refresh_list {
            self.last_list = self.backend.devices();
        }
        let status = self.status.lock().clone();
        (self.notify)(DeviceNotice::Changed {
            devices: self.last_list.clone(),
            status,
        });
    }

    /// AEC3's delay hint: from a sample entering the echo reference to its
    /// echo reaching the engine. Playout latency (the render lead and
    /// margin, the resampler, the device's output latency) plus capture
    /// latency (input latency plus the wait for a full 10 ms frame). AEC3
    /// refines it; the hint only speeds up convergence.
    fn update_aec_delay(&mut self) {
        let Some(rt) = self.runtime.upgrade() else {
            return;
        };
        let out_us = self.playout.stats.device_latency_us.load(Ordering::Relaxed) as i64;
        let lead_us = self.playout.stats.lead_us.load(Ordering::Relaxed) as i64;
        let in_us = self.capture.input_latency_us.load(Ordering::Relaxed) as i64;
        let buffers_us = lead_us + 1_000 + 700 + 5_000;
        let delay_ms = ((out_us + in_us + buffers_us) / 1000) as i32;
        let mut st = self.status.lock();
        if (delay_ms - st.aec_delay_ms).abs() >= 5 {
            st.aec_delay_ms = delay_ms;
            drop(st);
            if let Err(e) = rt.controller.lock().set_stream_delay_ms(delay_ms) {
                log::debug!("AEC delay hint: {e}");
            }
        }
    }
}
