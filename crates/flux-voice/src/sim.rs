//! Simulated devices for the tests: a silent "microphone" and a "speaker" that plays into
//! nothing, 48 kHz, each driven by a thread paced like a device (10 ms blocks on wall-clock
//! deadlines), calling the same handlers the real device callbacks call.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::backend::{
    ActiveStream, AudioBackend, AudioError, DeviceInfo, DeviceList, FaultCallback, InputHandler,
    OpenStream, OutputHandler, StreamFormat,
};

const SIM_INPUT: &str = "sim:mic";
const SIM_OUTPUT: &str = "sim:speaker";
/// Frames per callback: 10 ms.
const BLOCK: usize = 480;

pub struct SimBackend;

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

/// A stream whose thread runs `tick` every 10 ms, from `play` until the stream is dropped.
fn clock(name: &str, mut tick: impl FnMut() + Send + 'static) -> Box<SimStream> {
    let period = Duration::from_millis(10);
    let play = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let (playing, stopped) = (play.clone(), stop.clone());
    let thread = std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            crate::rt::promote_current_thread(crate::rt::RtParams {
                period,
                computation: Duration::from_millis(1),
                constraint: period,
            });
            let mut next: Option<Instant> = None;
            while !stopped.load(Ordering::Relaxed) {
                if !playing.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(1));
                    continue;
                }
                let deadline = *next.get_or_insert_with(Instant::now);
                let now = Instant::now();
                if deadline > now {
                    std::thread::sleep(deadline - now);
                }
                tick();
                next = Some(deadline + period);
            }
        })
        .expect("spawn simulated device");
    Box::new(SimStream {
        play,
        stop,
        thread: Some(thread),
    })
}

fn format(device_id: &str, device_name: &str, channels: u16) -> StreamFormat {
    StreamFormat {
        device_id: device_id.into(),
        device_name: device_name.into(),
        sample_rate: 48_000,
        channels,
        buffer_frames: Some(BLOCK as u32),
    }
}

impl AudioBackend for SimBackend {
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
        _on_fault: FaultCallback,
    ) -> Result<OpenStream, AudioError> {
        if device.is_some_and(|d| d != SIM_INPUT) {
            return Err(AudioError::NoDevice("input"));
        }
        let format = format(SIM_INPUT, "Simulated microphone", 1);
        let mut handler = make(&format);
        let silence = [0.0f32; BLOCK];
        let stream = clock("sim-mic", move || {
            handler.push(&silence, |s| s, Some(10_000))
        });
        Ok(OpenStream { format, stream })
    }

    fn open_output(
        &self,
        device: Option<&str>,
        make: &mut dyn FnMut(&StreamFormat) -> OutputHandler,
        _on_fault: FaultCallback,
    ) -> Result<OpenStream, AudioError> {
        if device.is_some_and(|d| d != SIM_OUTPUT) {
            return Err(AudioError::NoDevice("output"));
        }
        let format = format(SIM_OUTPUT, "Simulated speaker", 2);
        let mut handler = make(&format);
        let mut buf = vec![0.0f32; BLOCK * 2];
        let stream = clock("sim-speaker", move || {
            handler.render(&mut buf, |s| s, Some(0))
        });
        Ok(OpenStream { format, stream })
    }
}
