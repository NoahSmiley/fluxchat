//! Playout: mixes what the user hears and feeds the echo canceller.
//!
//! ```text
//! remote track ─► ring ─┐ (per-user gain)
//! remote track ─► ring ─┼─► far mix ─► master/deafen ─► limiter ─┬─► AEC render sink
//! mic test ────► ring ──┘ (loopback, not an echo reference) ──────┴─► resample 48k → device ─► out
//! ```
//!
//! Remote audio arrives in 10 ms blocks on libwebrtc's playout clock (its
//! synthetic audio device ticks every 10 ms of system time), while the
//! output device consumes on its own crystal. The two drift apart by tens to
//! hundreds of ppm, so the resampler that converts 48 kHz to the device rate
//! also runs a slowly adjusted ratio that holds the source buffers at their
//! target fill (a PI loop, at most +-0.5 %, inaudible). A source that runs
//! dry is re-primed (counted as an underrun); one that holds far more than
//! the target (it arrived during a stall) is trimmed back once.
//!
//! The state sits behind a mutex the device callback only `try_lock`s:
//! control threads never take it while a stream runs (they queue commands
//! through a lock-free ring), the device thread takes it only to reconfigure
//! for a new device while no callback runs.

use std::any::Any;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use flux_audio::RenderSink;
use parking_lot::Mutex;
use rtrb::{Consumer, Producer, RingBuffer};
use rubato::{
    Resampler, SincFixedOut, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};

use crate::RATE;

/// Most sources mixed at once (people in a room, plus the mic test).
const MAX_SOURCES: usize = 48;
/// Capacity of each source ring.
const SOURCE_RING_MS: usize = 500;
/// A source holding this much more than its target for
/// [`TRIM_AFTER_CHUNKS`] is trimmed back to the target.
const TRIM_EXCESS_MS: f32 = 50.0;
const TRIM_AFTER_CHUNKS: u32 = 40;
/// Limiter ceiling (about -0.2 dBFS) and release time.
const LIMIT_CEILING: f32 = 0.977;
const LIMIT_RELEASE_S: f32 = 0.25;
/// Largest drift correction (0.3 %: real clocks differ by well under
/// 0.03 %; the headroom only shortens recovery after a disturbance).
const MAX_DRIFT: f64 = 0.003;
/// The adaptive target grows this much after an underrun...
const TARGET_STEP_MS: f32 = 10.0;
const TARGET_MAX_MS: f32 = 80.0;
/// ...and shrinks by 1 ms after this many clean 5 ms chunks (10 s).
const TARGET_RELAX_CHUNKS: u32 = 2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceKind {
    /// Someone else's voice: mixed and used as the echo reference.
    Remote,
    /// The user's own processed microphone (mic test): mixed, but never an
    /// echo reference, or the canceller would remove the user's voice.
    Loopback,
}

#[derive(Clone, Copy, Debug)]
pub struct PlayoutConfig {
    /// Fill each source buffer is held at, which absorbs the jitter of the
    /// 10 ms remote blocks; most of the playout latency. It is a floor: an
    /// underrun raises the target by 10 ms (up to 80), and it relaxes back
    /// by 1 ms per 10 s without one.
    pub target_ms: f32,
}

impl Default for PlayoutConfig {
    fn default() -> Self {
        Self { target_ms: 20.0 }
    }
}

/// Lock-free statistics, readable from any thread.
#[derive(Default)]
pub struct PlayoutStats {
    pub callbacks: AtomicU64,
    /// Times a source ran dry and was re-primed (audible glitches).
    pub underruns: AtomicU64,
    /// Samples dropped to bring an over-full source back to its target.
    pub trimmed_samples: AtomicU64,
    /// Callbacks that found the state locked (only during device switches).
    pub contended: AtomicU64,
    pub device_latency_us: AtomicU32,
    /// Average fill of the remote source buffers, in microseconds.
    pub buffer_us: AtomicU32,
    /// Current (adaptive) fill target, in microseconds.
    pub target_us: AtomicU32,
    pub drift_ppm: AtomicI32,
    pub active_sources: AtomicU32,
    /// Level of what is played, dBFS (f32 bits).
    pub output_dbfs: AtomicU32,
    /// Total samples (48 kHz) that went to the echo reference.
    pub reference_samples: AtomicU64,
}

/// Values the control side changes without commands.
pub struct PlayoutParams {
    master_volume: AtomicU32,
    deafened: AtomicBool,
}

impl PlayoutParams {
    pub fn set_master_volume(&self, v: f32) {
        self.master_volume
            .store(v.clamp(0.0, 4.0).to_bits(), Ordering::Relaxed);
    }
    pub fn set_deafened(&self, on: bool) {
        self.deafened.store(on, Ordering::Relaxed);
    }
    fn master(&self) -> f32 {
        if self.deafened.load(Ordering::Relaxed) {
            0.0
        } else {
            f32::from_bits(self.master_volume.load(Ordering::Relaxed))
        }
    }
}

type Garbage = Box<dyn Any + Send>;

enum Cmd {
    Add(Box<Slot>),
    Remove(u64),
    RenderSink(Option<RenderSink>),
}

struct Slot {
    id: u64,
    kind: SourceKind,
    rx: Consumer<f32>,
    gain: Arc<AtomicU32>,
    /// Gain currently applied (ramped toward the target).
    g: f32,
    primed: bool,
    excess_chunks: u32,
}

struct Control {
    tx: Producer<Cmd>,
    garbage: Consumer<Garbage>,
}

pub struct PlayoutShared {
    state: Mutex<Playout>,
    ctl: Mutex<Control>,
    next_id: AtomicU64,
    pub params: PlayoutParams,
    pub stats: PlayoutStats,
}

impl PlayoutShared {
    pub fn new(config: PlayoutConfig, device_rate: u32) -> Arc<Self> {
        let (tx, rx) = RingBuffer::new(256);
        let (garbage_tx, garbage) = RingBuffer::new(256);
        Arc::new(Self {
            state: Mutex::new(Playout::new(config, device_rate, rx, garbage_tx)),
            ctl: Mutex::new(Control { tx, garbage }),
            next_id: AtomicU64::new(1),
            params: PlayoutParams {
                master_volume: AtomicU32::new(1f32.to_bits()),
                deafened: AtomicBool::new(false),
            },
            stats: PlayoutStats::default(),
        })
    }

    /// Real-time: renders mono samples at the device rate.
    pub fn render(&self, out: &mut [f32]) {
        self.stats.callbacks.fetch_add(1, Ordering::Relaxed);
        match self.state.try_lock() {
            Some(mut st) => st.render(out, &self.params, &self.stats),
            None => {
                out.fill(0.0);
                self.stats.contended.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Adds a source; the returned producer takes 48 kHz mono samples.
    /// `gain` is linear and may be changed at any time.
    pub fn add_source(&self, kind: SourceKind, gain: Arc<AtomicU32>) -> (u64, Producer<f32>) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = RingBuffer::new(RATE as usize * SOURCE_RING_MS / 1000);
        let g = f32::from_bits(gain.load(Ordering::Relaxed));
        self.send(Cmd::Add(Box::new(Slot {
            id,
            kind,
            rx,
            gain,
            g,
            primed: false,
            excess_chunks: 0,
        })));
        (id, tx)
    }

    pub fn remove_source(&self, id: u64) {
        self.send(Cmd::Remove(id));
    }

    /// Where the far-end mix goes as the echo canceller's reference.
    pub fn set_render_sink(&self, sink: Option<RenderSink>) {
        self.send(Cmd::RenderSink(sink));
    }

    /// Rebuilds the resampler for a new output device. Call only while no
    /// stream renders (between dropping the old stream and starting the new).
    pub fn reconfigure(&self, device_rate: u32) {
        let mut st = self.state.lock();
        st.reconfigure(device_rate);
        st.drain_commands();
        drop(st);
        self.collect_garbage();
    }

    /// Applies queued commands while no output stream is running.
    pub fn apply_pending(&self) {
        self.state.lock().drain_commands();
        self.collect_garbage();
    }

    fn send(&self, cmd: Cmd) {
        let mut ctl = self.ctl.lock();
        while let Ok(g) = ctl.garbage.pop() {
            drop(g);
        }
        if let Err(rtrb::PushError::Full(cmd)) = ctl.tx.push(cmd) {
            // Nothing has drained the queue for a long time, so no callback
            // is running: apply directly.
            drop(ctl);
            let mut st = self.state.lock();
            st.drain_commands();
            st.apply(cmd);
        }
    }

    fn collect_garbage(&self) {
        let mut ctl = self.ctl.lock();
        while let Ok(g) = ctl.garbage.pop() {
            drop(g);
        }
    }
}

struct Drift {
    /// Smoothed fill error, seconds.
    err: f32,
    integral: f32,
    rel: f64,
}

impl Drift {
    fn new() -> Self {
        Self {
            err: 0.0,
            integral: 0.0,
            rel: 1.0,
        }
    }

    /// Feeds the fill error of one chunk (seconds; `None` without sources)
    /// and returns the relative resampling ratio. Above 1 the output is
    /// stretched (sources drain slower), below 1 sources drain faster.
    fn update(&mut self, err_s: Option<f32>, dt: f32) -> f64 {
        // The buffer error obeys e'' + KP e' + KI e = 0: KI = KP^2 / 4 makes
        // it critically damped (no slow oscillation of latency and pitch),
        // settling in about 25 s. The smoothing (250 ms) hides the 10 ms
        // sawtooth of block arrivals and is fast against that.
        const ALPHA: f32 = 0.02;
        const KP: f32 = 0.3;
        const KI: f32 = KP * KP / 4.0;
        const INTEGRAL_MAX: f32 = 0.002 / KI;
        match err_s {
            Some(e) => {
                self.err += ALPHA * (e - self.err);
                self.integral = (self.integral + self.err * dt).clamp(-INTEGRAL_MAX, INTEGRAL_MAX);
            }
            None => self.err *= 1.0 - ALPHA,
        }
        let adj = (KP * self.err + KI * self.integral) as f64;
        self.rel = (1.0 - adj).clamp(1.0 - MAX_DRIFT, 1.0 + MAX_DRIFT);
        self.rel
    }
}

struct Playout {
    device_rate: u32,
    target_min: usize,
    target: usize,
    clean_chunks: u32,
    /// Boxed so a removed slot goes back to the control side as garbage
    /// (`Box<dyn Any>`) without an allocation on the audio thread.
    #[allow(clippy::vec_box)]
    slots: Vec<Box<Slot>>,
    cmd_rx: Consumer<Cmd>,
    garbage_tx: Producer<Garbage>,
    sink: Option<RenderSink>,
    resampler: SincFixedOut<f32>,
    /// 48 kHz scratch: everything audible, and the far end alone.
    mix: Vec<f32>,
    far: Vec<f32>,
    /// Device-rate output not yet handed to the device.
    chunk: Vec<f32>,
    chunk_pos: usize,
    chunk_len: usize,
    master: f32,
    limiter: f32,
    level_db: f32,
    drift: Drift,
}

fn sinc_params() -> SincInterpolationParameters {
    // 64 taps (0.7 ms of delay at 48 kHz), cutoff at 95 % of Nyquist:
    // transparent for voice at a fraction of a percent of one core.
    SincInterpolationParameters {
        sinc_len: 64,
        f_cutoff: 0.95,
        oversampling_factor: 128,
        interpolation: SincInterpolationType::Cubic,
        window: WindowFunction::BlackmanHarris2,
    }
}

const MAX_RATIO_RELATIVE: f64 = 1.0 + 2.0 * MAX_DRIFT;

fn ms_to_samples(ms: f32) -> usize {
    (ms * RATE as f32 / 1000.0) as usize
}

fn make_resampler(device_rate: u32) -> SincFixedOut<f32> {
    // 5 ms output chunks.
    let chunk = (device_rate as usize / 200).max(32);
    SincFixedOut::new(
        device_rate as f64 / RATE as f64,
        MAX_RATIO_RELATIVE,
        sinc_params(),
        chunk,
        1,
    )
    .expect("valid resampler parameters")
}

/// Most 48 kHz input one output chunk can need. rubato 0.14's own
/// `input_frames_max` for `SincFixedOut` multiplies by the ratio where the
/// input actually scales with its inverse, so it is too small whenever the
/// device rate is below 48 kHz.
fn max_input(resampler: &SincFixedOut<f32>, device_rate: u32) -> usize {
    let min_ratio = device_rate as f64 / RATE as f64 / MAX_RATIO_RELATIVE;
    let chunk = resampler.output_frames_max() as f64;
    (chunk / min_ratio).ceil() as usize + sinc_params().sinc_len + 8
}

impl Playout {
    fn new(
        config: PlayoutConfig,
        device_rate: u32,
        cmd_rx: Consumer<Cmd>,
        garbage_tx: Producer<Garbage>,
    ) -> Self {
        let resampler = make_resampler(device_rate);
        let max_in = max_input(&resampler, device_rate);
        let max_out = resampler.output_frames_max();
        Self {
            device_rate,
            target_min: ms_to_samples(config.target_ms),
            target: ms_to_samples(config.target_ms),
            clean_chunks: 0,
            slots: Vec::with_capacity(MAX_SOURCES),
            cmd_rx,
            garbage_tx,
            sink: None,
            resampler,
            mix: vec![0.0; max_in],
            far: vec![0.0; max_in],
            chunk: vec![0.0; max_out],
            chunk_pos: 0,
            chunk_len: 0,
            master: 1.0,
            limiter: 1.0,
            level_db: -150.0,
            drift: Drift::new(),
        }
    }

    fn reconfigure(&mut self, device_rate: u32) {
        if device_rate != self.device_rate {
            self.resampler = make_resampler(device_rate);
            self.mix = vec![0.0; max_input(&self.resampler, device_rate)];
            self.far = vec![0.0; self.mix.len()];
            self.chunk = vec![0.0; self.resampler.output_frames_max()];
            self.device_rate = device_rate;
        } else {
            self.resampler.reset();
        }
        self.chunk_pos = 0;
        self.chunk_len = 0;
        self.drift = Drift::new();
        for s in &mut self.slots {
            s.primed = false;
        }
    }

    fn dispose(&mut self, g: Garbage) {
        if let Err(rtrb::PushError::Full(g)) = self.garbage_tx.push(g) {
            drop(g);
        }
    }

    fn drain_commands(&mut self) {
        while let Ok(cmd) = self.cmd_rx.pop() {
            self.apply(cmd);
        }
    }

    fn apply(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Add(slot) => {
                if self.slots.len() < MAX_SOURCES {
                    self.slots.push(slot);
                } else {
                    self.dispose(slot);
                }
            }
            Cmd::Remove(id) => {
                if let Some(i) = self.slots.iter().position(|s| s.id == id) {
                    let slot = self.slots.swap_remove(i);
                    self.dispose(slot);
                }
            }
            Cmd::RenderSink(sink) => {
                if let Some(old) = std::mem::replace(&mut self.sink, sink) {
                    self.dispose(Box::new(old));
                }
            }
        }
    }

    fn render(&mut self, out: &mut [f32], params: &PlayoutParams, stats: &PlayoutStats) {
        self.drain_commands();
        let mut written = 0;
        while written < out.len() {
            if self.chunk_pos >= self.chunk_len {
                self.produce_chunk(params, stats);
                if self.chunk_len == 0 {
                    out[written..].fill(0.0);
                    return;
                }
            }
            let take = (out.len() - written).min(self.chunk_len - self.chunk_pos);
            out[written..written + take]
                .copy_from_slice(&self.chunk[self.chunk_pos..self.chunk_pos + take]);
            self.chunk_pos += take;
            written += take;
        }
    }

    /// Mixes one chunk at 48 kHz and resamples it to the device rate.
    fn produce_chunk(&mut self, params: &PlayoutParams, stats: &PlayoutStats) {
        let need = self.resampler.input_frames_next().min(self.mix.len());
        let fill_err = self.mix_sources(need, stats);

        // Master volume (0 while deafened), ramped across the chunk.
        let target = params.master();
        let start = self.master;
        let step = (target - start) / need.max(1) as f32;
        let mut peak = 0.0f32;
        for i in 0..need {
            let g = start + step * (i + 1) as f32;
            self.mix[i] *= g;
            self.far[i] *= g;
            peak = peak.max(self.mix[i].abs());
        }
        self.master = target;

        // Gain limiter on the total, applied to the far mix too so the echo
        // reference stays exactly what is played.
        // Instant attack (the whole chunk at the needed gain), smooth release;
        // the gain never exceeds what keeps this chunk's peak under the ceiling.
        let dt = need as f32 / RATE as f32;
        let want = if peak > LIMIT_CEILING {
            LIMIT_CEILING / peak
        } else {
            1.0
        };
        let (g_start, g_end) = if want <= self.limiter {
            (want, want)
        } else {
            let released =
                self.limiter + (1.0 - (-dt / LIMIT_RELEASE_S).exp()) * (want - self.limiter);
            (self.limiter, released)
        };
        let g_step = (g_end - g_start) / need.max(1) as f32;
        let mut energy = 0.0f32;
        for i in 0..need {
            let g = g_start + g_step * (i + 1) as f32;
            self.mix[i] = (self.mix[i] * g).clamp(-1.0, 1.0);
            self.far[i] = (self.far[i] * g).clamp(-1.0, 1.0);
            energy += self.mix[i] * self.mix[i];
        }
        self.limiter = g_end;
        let db = 10.0 * (energy / need.max(1) as f32 + 1e-15).log10();
        self.level_db += 0.3 * (db - self.level_db);
        stats
            .output_dbfs
            .store(self.level_db.to_bits(), Ordering::Relaxed);

        if let Some(sink) = &mut self.sink {
            sink.push(&self.far[..need]);
            stats
                .reference_samples
                .fetch_add(need as u64, Ordering::Relaxed);
        }

        let Self {
            resampler,
            mix,
            chunk,
            ..
        } = self;
        match resampler.process_into_buffer(&[&mix[..need]], &mut [&mut chunk[..]], None) {
            Ok((_, n)) => self.chunk_len = n,
            Err(_) => {
                // Cannot happen with the buffers sized by `max_input`; play
                // silence rather than stale samples if it ever does.
                self.chunk[..].fill(0.0);
                self.chunk_len = self.chunk.len();
            }
        }
        self.chunk_pos = 0;

        let rel = self.drift.update(fill_err, dt);
        let _ = self.resampler.set_resample_ratio_relative(rel, true);
        stats
            .drift_ppm
            .store(((rel - 1.0) * 1e6) as i32, Ordering::Relaxed);
    }

    /// Mixes `need` samples of every primed source into `mix` (and remote
    /// ones into `far`). Returns the average fill error of the sources that
    /// pace the drift loop, in seconds.
    fn mix_sources(&mut self, need: usize, stats: &PlayoutStats) -> Option<f32> {
        self.mix[..need].fill(0.0);
        self.far[..need].fill(0.0);
        let target = self.target;
        let trim_level = target + (TRIM_EXCESS_MS * RATE as f32 / 1000.0) as usize;
        let mut remote_err = 0.0f64;
        let mut remote_n = 0u32;
        let mut loop_err = None;
        let mut active = 0;
        let mut underrun = false;
        for slot in &mut self.slots {
            let avail = slot.rx.slots();
            if !slot.primed {
                if avail < target.max(need) {
                    continue;
                }
                slot.primed = true;
            }
            active += 1;
            let n = need.min(avail);
            if n < need {
                slot.primed = false;
                underrun = true;
                stats.underruns.fetch_add(1, Ordering::Relaxed);
            }
            let g_target = f32::from_bits(slot.gain.load(Ordering::Relaxed)).clamp(0.0, 4.0);
            let g_step = (g_target - slot.g) / need.max(1) as f32;
            if let Ok(chunk) = slot.rx.read_chunk(n) {
                let (a, b) = chunk.as_slices();
                let remote = slot.kind == SourceKind::Remote;
                for (i, &s) in a.iter().chain(b.iter()).enumerate() {
                    let v = s * (slot.g + g_step * (i + 1) as f32);
                    self.mix[i] += v;
                    if remote {
                        self.far[i] += v;
                    }
                }
                chunk.commit_all();
            }
            slot.g = g_target;

            let left = slot.rx.slots();
            if left > trim_level {
                slot.excess_chunks += 1;
                if slot.excess_chunks >= TRIM_AFTER_CHUNKS {
                    let drop_n = left - target;
                    if let Ok(chunk) = slot.rx.read_chunk(drop_n) {
                        chunk.commit_all();
                    }
                    stats
                        .trimmed_samples
                        .fetch_add(drop_n as u64, Ordering::Relaxed);
                    slot.excess_chunks = 0;
                }
            } else {
                slot.excess_chunks = 0;
            }
            if slot.primed {
                let err = left as f64 - target as f64;
                match slot.kind {
                    SourceKind::Remote => {
                        remote_err += err;
                        remote_n += 1;
                    }
                    SourceKind::Loopback => loop_err = Some(err),
                }
            }
        }
        stats.active_sources.store(active, Ordering::Relaxed);
        if underrun {
            self.target =
                (self.target + ms_to_samples(TARGET_STEP_MS)).min(ms_to_samples(TARGET_MAX_MS));
            self.clean_chunks = 0;
        } else if active > 0 {
            self.clean_chunks += 1;
            if self.clean_chunks >= TARGET_RELAX_CHUNKS {
                self.clean_chunks = 0;
                self.target = self
                    .target
                    .saturating_sub(ms_to_samples(1.0))
                    .max(self.target_min);
            }
        }
        stats.target_us.store(
            (self.target as u64 * 1_000_000 / RATE as u64) as u32,
            Ordering::Relaxed,
        );
        let err = if remote_n > 0 {
            Some(remote_err / remote_n as f64)
        } else {
            loop_err
        };
        let fill = err.map(|e| (e + target as f64).max(0.0)).unwrap_or(0.0);
        stats
            .buffer_us
            .store((fill * 1e6 / RATE as f64) as u32, Ordering::Relaxed);
        err.map(|e| (e / RATE as f64) as f32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gain(v: f32) -> Arc<AtomicU32> {
        Arc::new(AtomicU32::new(v.to_bits()))
    }

    fn push_all(tx: &mut Producer<f32>, s: &[f32]) {
        let chunk = tx.write_chunk_uninit(s.len()).unwrap();
        chunk.fill_from_iter(s.iter().copied());
    }

    #[test]
    fn mixes_sources_with_their_gains_at_48k() {
        let p = PlayoutShared::new(PlayoutConfig { target_ms: 10.0 }, RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        let (_, mut b) = p.add_source(SourceKind::Remote, gain(0.5));
        push_all(&mut a, &[0.2; 9600]);
        push_all(&mut b, &[0.2; 9600]);
        let mut out = vec![0.0; 4800];
        p.render(&mut out);
        // After the resampler's delay the mix is 0.2 + 0.1.
        let tail = &out[2400..];
        assert!(
            tail.iter().all(|&v| (v - 0.3).abs() < 1e-3),
            "{:?}",
            &tail[..8]
        );
        assert_eq!(p.stats.underruns.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn deafen_silences_and_ramps() {
        let p = PlayoutShared::new(PlayoutConfig { target_ms: 10.0 }, RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        push_all(&mut a, &[0.3; 12000]);
        let mut out = vec![0.0; 2400];
        p.render(&mut out);
        p.params.set_deafened(true);
        p.render(&mut out);
        p.render(&mut out);
        assert!(out[1200..].iter().all(|&v| v.abs() < 1e-6));
    }

    #[test]
    fn loopback_is_heard_but_not_an_echo_reference() {
        let p = PlayoutShared::new(PlayoutConfig { target_ms: 10.0 }, RATE);
        let mut engine = flux_audio::VoiceEngine::new(flux_audio::EngineConfig {
            echo_cancellation: false,
            noise_model: flux_audio::NsModel::Off,
            ..Default::default()
        })
        .unwrap();
        p.set_render_sink(engine.render_sink());
        let (_, mut lb) = p.add_source(SourceKind::Loopback, gain(1.0));
        let (_, mut far) = p.add_source(SourceKind::Remote, gain(1.0));
        push_all(&mut lb, &[0.25; 4800]);
        push_all(&mut far, &[0.0; 4800]);
        let mut out = vec![0.0; 2400];
        p.render(&mut out);
        assert!(out[1200..].iter().all(|&v| (v - 0.25).abs() < 1e-3));
        assert!(p.stats.reference_samples.load(Ordering::Relaxed) >= 2400);
    }

    #[test]
    fn resamples_to_44k1() {
        let p = PlayoutShared::new(PlayoutConfig { target_ms: 10.0 }, 44_100);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        // 1 kHz tone at 48 kHz.
        let tone: Vec<f32> = (0..48_000)
            .map(|i| 0.5 * (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / 48_000.0).sin())
            .collect();
        push_all(&mut a, &tone[..20_000]);
        let mut out = vec![0.0; 8820];
        p.render(&mut out);
        // Count zero crossings over the last 100 ms: 1 kHz -> ~200.
        let tail = &out[4410..];
        let crossings = tail
            .windows(2)
            .filter(|w| w[0] <= 0.0 && w[1] > 0.0)
            .count();
        assert!(
            (95..=105).contains(&crossings),
            "{crossings} rising crossings"
        );
    }

    #[test]
    fn drift_loop_holds_the_target() {
        // Producer slightly faster than the device (+300 ppm): without
        // correction the buffer would grow by ~0.3 ms per second.
        let p = PlayoutShared::new(PlayoutConfig { target_ms: 30.0 }, RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        let mut produced = 0.0f64;
        let mut out = vec![0.0; 480];
        for _ in 0..18_000 {
            // 3 minutes of 10 ms device callbacks.
            produced += 480.0 * 1.0003;
            let n = produced as usize;
            produced -= n as f64;
            let fits = n.min(a.slots());
            push_all(&mut a, &vec![0.1; fits]);
            p.render(&mut out);
        }
        let fill_ms = p.stats.buffer_us.load(Ordering::Relaxed) as f32 / 1000.0;
        let ppm = p.stats.drift_ppm.load(Ordering::Relaxed);
        assert!((25.0..=40.0).contains(&fill_ms), "fill {fill_ms} ms");
        assert!((-400..=-200).contains(&ppm), "drift {ppm} ppm");
        assert_eq!(p.stats.underruns.load(Ordering::Relaxed), 0);
        assert_eq!(p.stats.trimmed_samples.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn underruns_raise_the_target_and_it_relaxes_back() {
        let p = PlayoutShared::new(PlayoutConfig { target_ms: 20.0 }, RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        let mut out = vec![0.0; 480];
        push_all(&mut a, &[0.1; 1440]);
        for _ in 0..4 {
            p.render(&mut out); // runs dry: one underrun
        }
        assert_eq!(p.stats.underruns.load(Ordering::Relaxed), 1);
        assert_eq!(p.stats.target_us.load(Ordering::Relaxed), 30_000);
        // Steady supply: the target relaxes 1 ms per 10 s (2000 chunks of
        // 5 ms; each 10 ms render is two).
        for _ in 0..1_050 {
            push_all(&mut a, &[0.1; 480]);
            p.render(&mut out);
        }
        assert_eq!(p.stats.target_us.load(Ordering::Relaxed), 29_000);
    }

    #[test]
    fn over_full_source_is_trimmed_once() {
        let p = PlayoutShared::new(PlayoutConfig { target_ms: 20.0 }, RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        push_all(&mut a, &[0.1; 14_400]); // 300 ms backlog
        let mut out = vec![0.0; 480];
        for _ in 0..40 {
            push_all(&mut a, &[0.1; 480]);
            p.render(&mut out);
        }
        assert!(p.stats.trimmed_samples.load(Ordering::Relaxed) > 10_000);
        let fill_ms = p.stats.buffer_us.load(Ordering::Relaxed) as f32 / 1000.0;
        assert!(fill_ms < 40.0, "fill {fill_ms} ms");
    }
}
