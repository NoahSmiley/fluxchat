//! Capture: the device ring, resampled to 48 kHz, through the flux-audio
//! engine, out to the LiveKit source (and the mic-test loopback).
//!
//! The device callback only queues samples and wakes this thread, the way
//! libwebrtc's own audio device modules hand capture to a worker. Here the
//! engine runs (AEC3, the noise model, AGC2, limiter, VAD) and each 10 ms
//! frame goes to:
//!
//! * the [`NativeAudioSource`], created with queue size 0 so frames go
//!   straight to the Opus encoder on this thread: the microphone's clock
//!   paces the stream, nothing re-buffers it on a timer;
//! * the loopback ring when the mic test is on.
//!
//! While muted the source receives silence, so nothing of the microphone can
//! leave the machine even if the mute signal were lost.
//!
//! Voice gating (transmit only while speaking). The engine's detector
//! (Silero VAD on the processed signal, 250 ms hangover) opens the gate.
//! While it is closed the source gets digital silence, which Opus DTX
//! (published with gating on) turns into one packet every 400 ms after
//! 200 ms: the track keeps flowing and does not look muted. The last 80 ms
//! of processed audio wait in a pre-roll buffer; when the gate opens, the
//! part of it that holds sound (from where the level comes within 40 dB of
//! the frame that opened the gate) goes out first, back to back, so the
//! first syllable is not cut by the detector's own delay. Those frames put
//! the RTP timeline ahead of the wall clock by as much, which the
//! receivers' NetEq takes back by speeding up slightly (its accelerate).
//! The gate fades the pre-roll in over 2.5 ms and the last frame out over
//! 10 ms.

use std::borrow::Cow;
use std::future::Future;
use std::pin::pin;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError};
use std::sync::Arc;
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use flux_audio::frame::{f32_to_i16, Frame, FrameAssembler, FRAME_SIZE};
use flux_audio::VoiceEngine;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use rtrb::{Consumer, Producer};
use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};

use crate::RATE;

/// Capture-side state shared with the device callback and the control side.
#[derive(Default)]
pub struct CaptureShared {
    /// Unmuted: frames carry the microphone. Muted: frames carry silence.
    pub transmit: AtomicBool,
    /// Voice gating: transmit only while speaking.
    pub gating: AtomicBool,
    /// The gate is open (gating on and speech detected, or gating off).
    pub gate_open: AtomicBool,
    /// Times the gate opened.
    pub gate_openings: AtomicU64,
    /// Linear gain after processing (the "microphone volume"), f32 bits.
    pub mic_gain: AtomicU32,
    /// The engine's speech decision for the last frame.
    pub voice_active: AtomicBool,
    pub input_overflows: AtomicU64,
    pub input_latency_us: AtomicU32,
    /// Engine processing time per 10 ms frame: running mean and recent max.
    pub process_us: AtomicU32,
    pub process_max_us: AtomicU32,
    pub sent_frames: AtomicU64,
    pub send_failures: AtomicU64,
    /// Latched when the running model could not keep up for
    /// [`SLOW_WINDOWS`] consecutive 2 s windows (more than a tenth of their
    /// frames over [`SLOW_FRAME_US`], or the input ring overflowed); the
    /// control side clears it. `slow_model` is the model that was running,
    /// `slow_frames` how many frames of the last window were over budget and
    /// `slow_overflow` whether the capture fell behind the microphone.
    pub too_slow: AtomicBool,
    pub slow_model: AtomicU32,
    pub slow_frames: AtomicU32,
    pub slow_overflow: AtomicBool,
}

/// Frame time above which a frame counts as slow: 7 ms of the 10 ms budget.
pub const SLOW_FRAME_US: f32 = 7_000.0;
/// Frames per watchdog window (2 s).
const WINDOW_FRAMES: u32 = 200;
/// Slow frames that make a window slow: more than a tenth. A computer too
/// slow for the model has nearly every frame over; a busy one that keeps up
/// has a few (8 in 19 s at a load average of 25, an M4 Pro running
/// DPDFNet-2).
const SLOW_WINDOW_FRAMES: u32 = WINDOW_FRAMES / 10;
/// Consecutive slow windows before the model counts as too slow: what it
/// leads to (noise suppression off for the session) waits for 6 s of it, not
/// one bad moment such as another app starting up.
const SLOW_WINDOWS: u32 = 3;

/// The ring from the current input device, with its rate.
pub struct InputLink {
    rx: Consumer<f32>,
    chunk: usize,
    buf: Vec<f32>,
    resampler: Option<(SincFixedIn<f32>, Vec<f32>)>,
}

impl InputLink {
    pub fn new(rx: Consumer<f32>, device_rate: u32) -> Self {
        // 10 ms of device samples per step.
        let chunk = (device_rate as usize / 100).max(1);
        let resampler = (device_rate != RATE).then(|| {
            let params = SincInterpolationParameters {
                sinc_len: 128,
                f_cutoff: 0.95,
                oversampling_factor: 128,
                interpolation: SincInterpolationType::Cubic,
                window: WindowFunction::BlackmanHarris2,
            };
            let r = SincFixedIn::new(RATE as f64 / device_rate as f64, 1.0, params, chunk, 1)
                .expect("valid resampler parameters");
            let out = vec![0.0; r.output_frames_max()];
            (r, out)
        });
        Self {
            rx,
            chunk,
            buf: vec![0.0; chunk],
            resampler,
        }
    }
}

pub enum CaptureCmd {
    Input(Option<InputLink>),
    Publisher(Option<NativeAudioSource>),
    Loopback(Option<Producer<f32>>),
}

/// Pre-roll kept while the gate is closed: 80 ms.
const PREROLL: usize = 8;
/// Held frames quieter than this (-62 dBFS, mean power) are not sound.
const PREROLL_FLOOR: f32 = 6.3e-7;

fn power(frame: &Frame) -> f32 {
    frame.iter().map(|s| s * s).sum::<f32>() / FRAME_SIZE as f32
}
/// Fade-in of the pre-roll's first frame (2.5 ms).
const GATE_FADE_IN: usize = 120;

/// The transmit gate with its pre-roll.
struct Gate {
    open: bool,
    pre: [Frame; PREROLL],
    /// Frames held, oldest at `head`.
    len: usize,
    head: usize,
}

impl Gate {
    fn new() -> Self {
        Self {
            open: false,
            pre: [[0.0; FRAME_SIZE]; PREROLL],
            len: 0,
            head: 0,
        }
    }

    fn clear(&mut self) {
        self.len = 0;
        self.head = 0;
    }

    /// Holds a frame, pushing the oldest one out when full.
    fn hold(&mut self, frame: &Frame) {
        let slot = (self.head + self.len) % PREROLL;
        self.pre[slot] = *frame;
        if self.len < PREROLL {
            self.len += 1;
        } else {
            self.head = (self.head + 1) % PREROLL;
        }
    }
}

struct Processor {
    engine: VoiceEngine,
    shared: Arc<CaptureShared>,
    publisher: Option<NativeAudioSource>,
    loopback: Option<Producer<f32>>,
    gate: Gate,
    pcm: [i16; FRAME_SIZE],
    silence: [f32; FRAME_SIZE],
    gain: f32,
    mean_us: f32,
    max_us: f32,
    max_age: u32,
    watchdog: Watchdog,
    overflows_seen: u64,
}

impl Processor {
    fn process(&mut self, frame: &mut Frame) {
        let t0 = Instant::now();
        let st = self.engine.process_capture(frame);
        let us = t0.elapsed().as_secs_f32() * 1e6;
        let shared = Arc::clone(&self.shared);
        let seen = &mut self.overflows_seen;
        let overflowed = || {
            let overflows = shared.input_overflows.load(Ordering::Relaxed);
            std::mem::replace(seen, overflows) < overflows
        };
        if let Some(slow) = self.watchdog.frame(us, st.switching, overflowed) {
            let index = flux_audio::NsModel::ALL
                .iter()
                .position(|&m| m == st.model)
                .unwrap_or(0);
            shared.slow_model.store(index as u32, Ordering::Relaxed);
            shared.slow_frames.store(slow.frames, Ordering::Relaxed);
            shared
                .slow_overflow
                .store(slow.overflowed, Ordering::Relaxed);
            shared.too_slow.store(true, Ordering::Relaxed);
        }
        self.mean_us += 0.02 * (us - self.mean_us);
        self.max_age += 1;
        if us > self.max_us || self.max_age > 200 {
            self.max_us = us;
            self.max_age = 0;
        }
        shared
            .process_us
            .store(self.mean_us as u32, Ordering::Relaxed);
        shared
            .process_max_us
            .store(self.max_us as u32, Ordering::Relaxed);
        shared
            .voice_active
            .store(st.voice_active, Ordering::Relaxed);

        let target = f32::from_bits(shared.mic_gain.load(Ordering::Relaxed)).clamp(0.0, 4.0);
        if target != 1.0 || self.gain != 1.0 {
            let step = (target - self.gain) / FRAME_SIZE as f32;
            for (i, s) in frame.iter_mut().enumerate() {
                *s = (*s * (self.gain + step * (i + 1) as f32)).clamp(-1.0, 1.0);
            }
            self.gain = target;
        }

        let transmit = shared.transmit.load(Ordering::Relaxed);
        if !shared.gating.load(Ordering::Relaxed) {
            self.gate.clear();
            self.gate.open = true;
            shared.gate_open.store(true, Ordering::Relaxed);
            self.emit(frame, transmit);
            return;
        }
        if self.gate.open {
            if st.voice_active {
                self.emit(frame, transmit);
            } else {
                // Hangover over: fade this frame out, then silence.
                let n = FRAME_SIZE as f32;
                for (i, s) in frame.iter_mut().enumerate() {
                    *s *= 1.0 - (i + 1) as f32 / n;
                }
                self.emit(frame, transmit);
                self.gate.open = false;
                self.gate.clear();
                shared.gate_open.store(false, Ordering::Relaxed);
            }
        } else if st.voice_active {
            // Open: the pre-roll first, then this frame. Held frames before
            // the sound began (more than 40 dB under this frame, or under
            // -62 dBFS) stay unsent: every frame sent ahead of time is time
            // the listeners' jitter buffers must catch up on.
            self.gate.open = true;
            shared.gate_open.store(true, Ordering::Relaxed);
            shared.gate_openings.fetch_add(1, Ordering::Relaxed);
            let floor = (power(frame) * 1e-4).max(PREROLL_FLOOR);
            let mut skip = 0;
            while skip < self.gate.len
                && power(&self.gate.pre[(self.gate.head + skip) % PREROLL]) < floor
            {
                skip += 1;
            }
            let held = self.gate.len - skip;
            let first = (self.gate.head + skip) % PREROLL;
            // Whatever goes first fades in over 2.5 ms.
            let lead: &mut [f32] = if held > 0 {
                &mut self.gate.pre[first][..GATE_FADE_IN]
            } else {
                &mut frame[..GATE_FADE_IN]
            };
            for (i, s) in lead.iter_mut().enumerate() {
                *s *= (i + 1) as f32 / (GATE_FADE_IN + 1) as f32;
            }
            for k in 0..held {
                let f = self.gate.pre[(first + k) % PREROLL];
                // While muted the timeline stays one frame per frame.
                if transmit {
                    self.emit(&f, true);
                } else if let Some(lb) = &mut self.loopback {
                    push_frame(lb, &f);
                }
            }
            self.gate.clear();
            self.emit(frame, transmit);
        } else {
            self.gate.hold(frame);
            self.emit(&self.silence.clone(), transmit);
        }
    }

    /// Sends one frame: to the loopback as is, to the source as is or, when
    /// muted, as silence.
    fn emit(&mut self, frame: &Frame, transmit: bool) {
        if let Some(lb) = &mut self.loopback {
            push_frame(lb, frame);
        }
        let sent: &Frame = if transmit { frame } else { &self.silence };
        if let Some(source) = &self.publisher {
            for (d, &s) in self.pcm.iter_mut().zip(sent.iter()) {
                *d = f32_to_i16(s);
            }
            if send(source, &self.pcm) {
                self.shared.sent_frames.fetch_add(1, Ordering::Relaxed);
            } else {
                self.shared.send_failures.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

/// The real-time watchdog: a 2 s window is slow when more than a tenth of
/// its frames take over 7 ms or the input ring overflowed (the capture fell
/// behind the microphone); three slow windows in a row flag the running model
/// as too slow. Windows during start-up, device changes and model switches
/// (two models run while they crossfade) are ignored.
struct Watchdog {
    window_frames: u32,
    window_slow: u32,
    /// Windows still to ignore (start-up, model switches, device changes).
    window_skip: u32,
    /// Consecutive slow windows so far.
    slow_windows: u32,
}

/// What the watchdog saw in the window that made the model count as too slow.
struct TooSlow {
    frames: u32,
    overflowed: bool,
}

impl Watchdog {
    /// Starting up: the first window is ignored.
    fn new() -> Self {
        Self {
            window_frames: 0,
            window_slow: 0,
            window_skip: 1,
            slow_windows: 0,
        }
    }

    /// Starts a fresh window and ignores it (a new device, a model switch).
    fn restart(&mut self) {
        self.window_frames = 0;
        self.window_slow = 0;
        self.window_skip = self.window_skip.max(1);
    }

    /// One frame that took `us`, during a model switch or not; `overflowed`
    /// says at a window's end whether the input ring overflowed during it.
    /// Returns what made the model count as too slow, when it does.
    fn frame(
        &mut self,
        us: f32,
        switching: bool,
        overflowed: impl FnOnce() -> bool,
    ) -> Option<TooSlow> {
        if switching {
            self.restart();
            return None;
        }
        self.window_frames += 1;
        if us > SLOW_FRAME_US {
            self.window_slow += 1;
        }
        if self.window_frames < WINDOW_FRAMES {
            return None;
        }
        let overflowed = overflowed();
        let frames = std::mem::take(&mut self.window_slow);
        self.window_frames = 0;
        if self.window_skip > 0 {
            self.window_skip -= 1;
            self.slow_windows = 0;
        } else if frames > SLOW_WINDOW_FRAMES || overflowed {
            self.slow_windows += 1;
            if self.slow_windows >= SLOW_WINDOWS {
                self.slow_windows = 0;
                return Some(TooSlow { frames, overflowed });
            }
        } else {
            self.slow_windows = 0;
        }
        None
    }
}

fn push_frame(tx: &mut Producer<f32>, frame: &Frame) {
    if let Ok(chunk) = tx.write_chunk_uninit(FRAME_SIZE) {
        chunk.fill_from_iter(frame.iter().copied());
    }
}

/// Hands one 10 ms frame to the source. With a zero queue the source
/// delivers synchronously, so the future completes on its first poll and no
/// executor is involved.
fn send(source: &NativeAudioSource, pcm: &[i16; FRAME_SIZE]) -> bool {
    let frame = AudioFrame {
        data: Cow::Borrowed(&pcm[..]),
        sample_rate: RATE,
        num_channels: 1,
        samples_per_channel: FRAME_SIZE as u32,
    };
    let mut fut = pin!(source.capture_frame(&frame));
    let mut cx = Context::from_waker(Waker::noop());
    matches!(fut.as_mut().poll(&mut cx), Poll::Ready(Ok(())))
}

/// Runs the capture thread until the command channel closes, then hands
/// the engine back (its noise model is kept for the next call).
pub fn run(
    engine: VoiceEngine,
    shared: Arc<CaptureShared>,
    commands: Receiver<CaptureCmd>,
) -> VoiceEngine {
    // 10 ms frames; DPDFNet-2 takes about 2.4 ms of each on an M4 Pro,
    // turning it on (two models running while it warms up, 2 s) a little
    // more, and slower computers more.
    let got = crate::rt::promote_current_thread(crate::rt::RtParams {
        period: Duration::from_millis(10),
        computation: Duration::from_millis(8),
        constraint: Duration::from_millis(10),
    });
    log::info!("capture thread: {got}");
    let mut input: Option<InputLink> = None;
    let mut assembler = FrameAssembler::new();
    let mut p = Processor {
        engine,
        shared,
        publisher: None,
        loopback: None,
        gate: Gate::new(),
        pcm: [0; FRAME_SIZE],
        silence: [0.0; FRAME_SIZE],
        gain: 1.0,
        mean_us: 0.0,
        max_us: 0.0,
        max_age: 0,
        watchdog: Watchdog::new(),
        overflows_seen: 0,
    };
    loop {
        loop {
            match commands.try_recv() {
                Ok(CaptureCmd::Input(link)) => {
                    input = link;
                    assembler.clear();
                    // A new device starts with a fresh watchdog window.
                    p.watchdog.restart();
                }
                Ok(CaptureCmd::Publisher(source)) => p.publisher = source,
                Ok(CaptureCmd::Loopback(tx)) => p.loopback = tx,
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return p.engine,
            }
        }
        let mut worked = false;
        if let Some(link) = input.as_mut() {
            while link.rx.slots() >= link.chunk {
                worked = true;
                if let Ok(chunk) = link.rx.read_chunk(link.chunk) {
                    let (a, b) = chunk.as_slices();
                    link.buf[..a.len()].copy_from_slice(a);
                    link.buf[a.len()..].copy_from_slice(b);
                    chunk.commit_all();
                }
                let samples: &[f32] = match link.resampler.as_mut() {
                    Some((r, out)) => {
                        match r.process_into_buffer(&[&link.buf[..]], &mut [&mut out[..]], None) {
                            Ok((_, n)) => &out[..n],
                            Err(_) => &[],
                        }
                    }
                    None => &link.buf[..],
                };
                assembler.push(samples, |frame| p.process(frame));
            }
        }
        if !worked {
            std::thread::park_timeout(Duration::from_millis(20));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs `windows` 2 s windows, `slow` of each window's frames over 7 ms
    /// and the input ring overflowing in each or not; returns the windows
    /// (counted from 1) at whose end the model counted as too slow.
    fn run(watchdog: &mut Watchdog, windows: u32, slow: u32, overflow: bool) -> Vec<u32> {
        let mut flagged = Vec::new();
        for window in 1..=windows {
            for frame in 0..WINDOW_FRAMES {
                let us = if frame < slow { 8_000.0 } else { 2_400.0 };
                if watchdog.frame(us, false, || overflow).is_some() {
                    flagged.push(window);
                }
            }
        }
        flagged
    }

    /// The busy computer of the native benchmark kept up with 8 frames over
    /// 7 ms in 19 s: 3 in every window here, which the earlier rule (more
    /// than 1 % in two windows) took for a computer too slow.
    #[test]
    fn a_busy_computer_that_keeps_up_is_not_too_slow() {
        let mut watchdog = Watchdog::new();
        assert!(run(&mut watchdog, 60, 3, false).is_empty());
        // Nor a tenth of every window's frames over, for two minutes.
        assert!(run(&mut watchdog, 60, 20, false).is_empty());
    }

    #[test]
    fn a_computer_too_slow_counts_after_three_windows() {
        let mut watchdog = Watchdog::new();
        // The first window (starting up) is ignored, then three slow ones.
        assert_eq!(run(&mut watchdog, 4, 21, false), [4]);
        assert_eq!(run(&mut watchdog, 6, 200, false), [3, 6]);
    }

    #[test]
    fn overflows_make_a_window_slow() {
        let mut watchdog = Watchdog::new();
        assert_eq!(run(&mut watchdog, 4, 0, true), [4]);
    }

    #[test]
    fn a_new_device_or_a_model_switch_starts_over() {
        let mut watchdog = Watchdog::new();
        assert!(run(&mut watchdog, 3, 200, false).is_empty());
        watchdog.restart();
        // The window after is ignored, and three slow ones follow it.
        assert_eq!(run(&mut watchdog, 4, 200, false), [4]);

        let mut watchdog = Watchdog::new();
        assert!(run(&mut watchdog, 3, 200, false).is_empty());
        assert!(watchdog.frame(8_000.0, true, || false).is_none());
        assert_eq!(run(&mut watchdog, 4, 200, false), [4]);
    }
}
