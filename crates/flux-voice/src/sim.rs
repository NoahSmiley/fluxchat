//! Simulated devices for tests and the headless harness: a "microphone"
//! that plays a signal and a "speaker" that records, each driven by a thread
//! paced like a device (fixed blocks on wall-clock deadlines, optionally a
//! skewed clock), calling the same handlers the real device callbacks call.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::backend::{
    ActiveStream, AudioBackend, AudioError, DeviceInfo, DeviceList, FaultCallback, InputHandler,
    OpenStream, OutputHandler, StreamFault, StreamFormat,
};

pub const SIM_INPUT: &str = "sim:mic";
pub const SIM_OUTPUT: &str = "sim:speaker";

#[derive(Clone, Copy, Debug)]
pub struct SimConfig {
    pub input_rate: u32,
    pub output_rate: u32,
    pub input_channels: u16,
    pub output_channels: u16,
    /// Callback period, ms.
    pub block_ms: f32,
    /// Clock error of each device, ppm (positive: runs fast).
    pub input_skew_ppm: f64,
    pub output_skew_ppm: f64,
}

impl Default for SimConfig {
    fn default() -> Self {
        Self {
            input_rate: 48_000,
            output_rate: 48_000,
            input_channels: 1,
            output_channels: 2,
            block_ms: 10.0,
            input_skew_ppm: 0.0,
            output_skew_ppm: 0.0,
        }
    }
}

/// What the simulated speaker played.
#[derive(Clone, Debug, Default)]
pub struct Recording {
    /// Mono (first channel), at the output rate.
    pub samples: Vec<f32>,
    pub rate: u32,
    /// When the first recorded block was rendered.
    pub started: Option<Instant>,
}

#[derive(Default)]
struct SimState {
    /// Mono signal at the input rate; silence once it has been played.
    input: Vec<f32>,
    input_pos: usize,
    /// When the first sample of `input` was "captured".
    input_started: Option<Instant>,
    recording: Recording,
    record: bool,
    faults: Vec<(bool, FaultCallback)>,
}

#[derive(Clone)]
pub struct SimBackend {
    config: SimConfig,
    state: Arc<Mutex<SimState>>,
}

impl SimBackend {
    pub fn new(config: SimConfig) -> Self {
        Self {
            config,
            state: Arc::new(Mutex::new(SimState {
                recording: Recording {
                    rate: config.output_rate,
                    ..Recording::default()
                },
                ..SimState::default()
            })),
        }
    }

    /// Queues `signal` (mono, at the input rate) to be captured from the
    /// next block on.
    pub fn play_into_mic(&self, signal: Vec<f32>) {
        let mut st = self.state.lock();
        st.input = signal;
        st.input_pos = 0;
        st.input_started = None;
    }

    /// When the first sample of the last queued signal was captured.
    pub fn mic_started(&self) -> Option<Instant> {
        self.state.lock().input_started
    }

    pub fn mic_finished(&self) -> bool {
        let st = self.state.lock();
        st.input_pos >= st.input.len()
    }

    /// Starts (or restarts) recording the speaker.
    pub fn start_recording(&self) {
        let mut st = self.state.lock();
        st.recording = Recording {
            rate: self.config.output_rate,
            ..Recording::default()
        };
        st.record = true;
    }

    pub fn take_recording(&self) -> Recording {
        let mut st = self.state.lock();
        st.record = false;
        std::mem::take(&mut st.recording)
    }

    /// Reports `fault` on the open input or output stream, as a driver would.
    pub fn inject_fault(&self, output: bool, fault: StreamFault) {
        let faults: Vec<FaultCallback> = self
            .state
            .lock()
            .faults
            .iter()
            .filter(|(o, _)| *o == output)
            .map(|(_, f)| f.clone())
            .collect();
        if let Some(f) = faults.last() {
            f(fault);
        }
    }
}

struct SimStream {
    play: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl ActiveStream for SimStream {
    fn play(&self) -> Result<(), AudioError> {
        self.play.store(true, Ordering::Relaxed);
        Ok(())
    }
}

impl Drop for SimStream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn period(rate: u32, block: usize, skew_ppm: f64) -> Duration {
    Duration::from_secs_f64(block as f64 / rate as f64 / (1.0 + skew_ppm * 1e-6))
}

/// Runs `tick` on device-like deadlines until stopped.
fn spawn_clock(
    name: &str,
    period: Duration,
    play: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    mut tick: impl FnMut(Instant) + Send + 'static,
) -> JoinHandle<()> {
    std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            crate::rt::promote_current_thread(crate::rt::RtParams {
                period,
                computation: Duration::from_millis(1),
                constraint: period,
            });
            let mut next: Option<Instant> = None;
            while !stop.load(Ordering::Relaxed) {
                if !play.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(1));
                    continue;
                }
                let deadline = *next.get_or_insert_with(Instant::now);
                let now = Instant::now();
                if deadline > now {
                    std::thread::sleep(deadline - now);
                }
                tick(deadline);
                next = Some(deadline + period);
            }
        })
        .expect("spawn simulated device")
}

impl AudioBackend for SimBackend {
    fn name(&self) -> &'static str {
        "sim"
    }

    fn devices(&self) -> DeviceList {
        DeviceList {
            inputs: vec![DeviceInfo {
                id: SIM_INPUT.into(),
                name: "Simulated microphone".into(),
                is_default: true,
            }],
            outputs: vec![DeviceInfo {
                id: SIM_OUTPUT.into(),
                name: "Simulated speaker".into(),
                is_default: true,
            }],
        }
    }

    fn open_input(
        &self,
        device: Option<&str>,
        make: &mut dyn FnMut(&StreamFormat) -> InputHandler,
        on_fault: FaultCallback,
    ) -> Result<OpenStream, AudioError> {
        if device.is_some_and(|d| d != SIM_INPUT) {
            return Err(AudioError::NoDevice("input"));
        }
        let c = self.config;
        let block = (c.input_rate as f32 * c.block_ms / 1000.0) as usize;
        let format = StreamFormat {
            device_id: SIM_INPUT.into(),
            device_name: "Simulated microphone".into(),
            sample_rate: c.input_rate,
            channels: c.input_channels,
            buffer_frames: Some(block as u32),
        };
        let mut handler = make(&format);
        self.state.lock().faults.push((false, on_fault));
        let state = self.state.clone();
        let ch = c.input_channels as usize;
        let mut buf = vec![0.0f32; block * ch];
        let block_dur = Duration::from_secs_f64(block as f64 / c.input_rate as f64);
        let latency_us = block_dur.as_micros() as u32;
        let play = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let thread = spawn_clock(
            "sim-mic",
            period(c.input_rate, block, c.input_skew_ppm),
            play.clone(),
            stop.clone(),
            move |deadline| {
                {
                    let mut st = state.lock();
                    let pos = st.input_pos;
                    let len = st.input.len();
                    if pos == 0 && len > 0 {
                        // The block delivered now was captured over the last period.
                        st.input_started = Some(deadline - block_dur);
                    }
                    for f in 0..block {
                        let v = if pos + f < len {
                            st.input[pos + f]
                        } else {
                            0.0
                        };
                        for k in 0..ch {
                            buf[f * ch + k] = v;
                        }
                    }
                    st.input_pos = pos + block;
                }
                handler.push(&buf, |s| s, Some(latency_us));
            },
        );
        Ok(OpenStream {
            format,
            stream: Box::new(SimStream {
                play,
                stop,
                thread: Some(thread),
            }),
            keep_alive: None,
        })
    }

    fn open_output(
        &self,
        device: Option<&str>,
        make: &mut dyn FnMut(&StreamFormat) -> OutputHandler,
        on_fault: FaultCallback,
    ) -> Result<OpenStream, AudioError> {
        if device.is_some_and(|d| d != SIM_OUTPUT) {
            return Err(AudioError::NoDevice("output"));
        }
        let c = self.config;
        let block = (c.output_rate as f32 * c.block_ms / 1000.0) as usize;
        let format = StreamFormat {
            device_id: SIM_OUTPUT.into(),
            device_name: "Simulated speaker".into(),
            sample_rate: c.output_rate,
            channels: c.output_channels,
            buffer_frames: Some(block as u32),
        };
        let mut handler = make(&format);
        self.state.lock().faults.push((true, on_fault));
        let state = self.state.clone();
        let ch = c.output_channels as usize;
        let mut buf = vec![0.0f32; block * ch];
        let play = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let thread = spawn_clock(
            "sim-speaker",
            period(c.output_rate, block, c.output_skew_ppm),
            play.clone(),
            stop.clone(),
            move |deadline| {
                handler.render(&mut buf, |s| s, Some(0));
                let mut st = state.lock();
                if st.record {
                    if st.recording.started.is_none() {
                        st.recording.started = Some(deadline);
                    }
                    st.recording
                        .samples
                        .extend(buf.chunks_exact(ch).map(|f| f[0]));
                }
            },
        );
        Ok(OpenStream {
            format,
            stream: Box::new(SimStream {
                play,
                stop,
                thread: Some(thread),
            }),
            keep_alive: None,
        })
    }
}
