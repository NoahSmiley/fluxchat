//! Playout: mixes what the user hears and feeds the echo canceller.
//!
//! ```text
//!                (per source: concealment, time-stretch)
//! remote track ─► ring ─► stretcher ─┐ per-user gain
//! remote track ─► ring ─► stretcher ─┼─► far mix ─► master/deafen ─► limiter ─┬─► AEC render sink
//! mic test ────► ring ─► stretcher ──┘ (loopback, not an echo reference) ─────┴─► resample ─► device ring ─► device
//! ```
//!
//! Threads. The playout thread (real-time priority, see [`crate::rt`]) does
//! all the work; the device callback only copies the device ring into the
//! device's buffer and wakes it. The thread renders just in time: it wakes
//! a "lead" (3 ms) before the next callback is due and renders what that
//! callback will take plus 1 ms. A callback that finds the ring short
//! (the thread was late) raises the lead by 1 ms, up to the device period
//! plus 30 ms of read-ahead; it relaxes by 0.5 ms per 10 s without one.
//! On Windows the lead never drops below one device period: the thread
//! renders as soon as each callback has taken its buffer, as it cannot
//! sleep to a point within a period there.
//!
//! Clocks. Remote audio is pulled on the output device's clock: when this
//! playout owns libwebrtc's playout clock (see [`PulledSource`]), it pulls
//! every remote stream's NetEq 10 ms at a time, just before it mixes, and
//! the frames arrive in its per-source buffers synchronously. NetEq then
//! conceals losses and absorbs the sender's clock itself, and a remote
//! source holds at most one pull of leftovers. Sources fed from elsewhere
//! (the mic test's loopback, or remote audio when another client in the
//! process owns the clock and libwebrtc's own 10 ms timer drives it) arrive
//! on another clock; for them the resampler that converts 48 kHz to the
//! device rate runs a slowly adjusted ratio (a PI loop, at most +-0.3 %,
//! inaudible) that holds their buffers at their target fill.
//!
//! Targets (sources on another clock). Each source's target fill adapts to
//! how its arrivals actually dip: every 10 ms the dip below its mean fill
//! (plus anything concealed) goes into a histogram that forgets with a 5 s
//! time constant, and the target is its 99.9th percentile (in effect the
//! deepest dip of the last few seconds) plus 3 ms, never below the
//! configured floor. A shortfall also lifts the target at once by its
//! depth, a lift that halves every second. So a lone hiccup costs one
//! concealment, a jittery stretch raises the latency only while it lasts,
//! and the target is back down within seconds after it.
//!
//! Corrections ([`crate::stretch`]; sources on another clock, a pulled
//! source needs none). A source that runs dry is concealed (its last pitch
//! period repeated, crossfaded back) instead of going silent; one more than
//! 10 ms over its target gets time removed (WSOLA, in pauses or on pitch
//! periods), one 6 ms under gets a period inserted.
//!
//! The mixer state sits behind a mutex that only the playout thread takes
//! while a stream runs; control threads queue commands through a lock-free
//! ring and get removed sources back through another, so the playout
//! thread never frees memory.

use std::any::Any;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::Thread;
use std::time::{Duration, Instant};

use flux_audio::dsp::limiter::Limiter;
use flux_audio::RenderSink;
use parking_lot::Mutex;
use rtrb::{Consumer, Producer, RingBuffer};
use rubato::{
    Resampler, SincFixedOut, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};

use crate::rt::{self, RtParams};
use crate::stretch::{self, Plan, Stretcher};
use crate::RATE;

/// Most sources mixed at once (people in a room, plus the mic test).
const MAX_SOURCES: usize = 48;
/// Capacity of each source ring.
const SOURCE_RING_MS: usize = 500;
/// Limiter ceiling (about -0.2 dBFS) and release time.
const LIMIT_CEILING: f32 = 0.977;
const LIMIT_RELEASE_S: f32 = 0.25;
/// Largest drift correction (0.3 %: real clocks differ by well under
/// 0.03 %; the headroom only shortens recovery after a disturbance).
const MAX_DRIFT: f64 = 0.003;
/// Fill errors beyond this are left to the stretcher: the drift loop sees
/// them clamped and does not integrate them.
const DRIFT_ERR_MAX_S: f32 = 0.008;
/// Resampler output per step, ms.
const CHUNK_MS: f32 = 2.5;
/// Adaptive target: nearly the deepest recent dip (the 99.9th percentile,
/// which a dip leaves again about 3.5 s after it) plus a margin, between the
/// configured floor and this ceiling.
const TARGET_MARGIN_MS: f32 = 3.0;
const TARGET_MAX_MS: f32 = 80.0;
/// Dip histogram: 1 ms bins; forgetting per 10 ms window (5 s constant).
const DIP_BINS: usize = 120;
const DIP_FORGET: f32 = 0.998;
const DIP_QUANTILE: f32 = 0.999;
/// The lift after a shortfall halves every second (per 10 ms window).
const LIFT_DECAY: f32 = 0.993_09;
/// Time constant of a source's mean fill: long enough that the dip of a
/// late block and the burst after it leave it alone (the buffer is there
/// to absorb those), short enough to follow a target change.
const FILL_MEAN_S: f32 = 1.0;
/// Stretching (on the mean fill): remove above target + 10 ms, insert below
/// target - 6 ms, and flush outright beyond target + 150 ms (the device
/// stalled).
const EXCESS_MS: f32 = 10.0;
const DEFICIT_MS: f32 = 6.0;
const FLUSH_MS: f32 = 150.0;
/// An excess older than this accepts weaker splice matches.
const URGENT_AFTER_S: f32 = 1.0;
/// Device ring: capacity, and what the thread keeps beyond one callback.
const DEVICE_RING_MS: u32 = 100;
const DEVICE_MARGIN_MS: u32 = 1;
/// Lead: start, floor, and the most read-ahead beyond one device period.
#[cfg(not(windows))]
const LEAD_START_US: u32 = 3_000;
// Windows timers tick in milliseconds or worse: render as soon as the
// callback has taken its buffer, with a 10 ms device period that is a
// full period ahead.
#[cfg(windows)]
const LEAD_START_US: u32 = 12_000;
const LEAD_MIN_US: u32 = 2_000;
/// The lowest lead for a device period. Below one period the thread sleeps
/// until a point between callbacks; on Windows that sleep ends on the
/// system timer tick (about 15.6 ms unless raised), often after the next
/// callback has woken the thread and moved the point on, so the ring ran
/// dry, the lead rose 1 ms, relaxed back after 10 s, and the output dropped
/// out again every 20 s or so. There the floor is the period itself.
fn lead_floor_us(period_us: u64) -> u32 {
    if cfg!(windows) {
        (period_us.min(u64::from(u32::MAX)) as u32).max(LEAD_MIN_US)
    } else {
        LEAD_MIN_US
    }
}
const READ_AHEAD_MAX_US: u32 = 30_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceKind {
    /// Someone else's voice: mixed and used as the echo reference.
    Remote,
    /// The user's own processed microphone (mic test): mixed, but never an
    /// echo reference, or the canceller would remove the user's voice.
    Loopback,
}

/// Lowest target fill of each source buffer: 10 ms. The target adapts
/// above it to the jitter each source shows (see the module docs).
const FLOOR: usize = RATE as usize / 100;

/// Lock-free statistics, readable from any thread.
#[derive(Default)]
pub struct PlayoutStats {
    /// Times a source ran dry (each concealed, not silent).
    pub underruns: AtomicU64,
    /// Samples (48 kHz) synthesized while sources were dry.
    pub concealed_samples: AtomicU64,
    /// Samples removed by time-stretching (and flushes).
    pub trimmed_samples: AtomicU64,
    /// Samples inserted by time-stretching.
    pub inserted_samples: AtomicU64,
    /// Callbacks that found the device ring short (the playout thread was
    /// late): the only glitches that are not concealed.
    pub device_underruns: AtomicU64,
    pub device_latency_us: AtomicU32,
    /// Average fill of the remote source buffers, in microseconds.
    pub buffer_us: AtomicU32,
    /// Average (adaptive) target of the remote sources, in microseconds.
    pub target_us: AtomicU32,
    pub drift_ppm: AtomicI32,
    /// How far ahead of each callback the thread renders, microseconds.
    pub lead_us: AtomicU32,
    /// Blocks in which the limiter reduced the gain.
    pub limited_blocks: AtomicU64,
    /// Push-to-talk sounds played ([`PlayoutShared::play_cue`]).
    pub cues: AtomicU64,
}

/// Lets a puller travel through the `Any + Send` garbage queue.
struct SendPuller(#[allow(dead_code)] Puller);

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

/// What the device callback reports to the playout thread.
#[derive(Default)]
pub(crate) struct DeviceTiming {
    /// A device ring is attached (a stream is open).
    attached: AtomicBool,
    rate: AtomicU32,
    /// Frames per callback the backend announced (before the first one).
    announced_frames: AtomicU32,
    /// Time of the last callback (ns since the playout's epoch; 0: none
    /// yet) and how many frames it took (0 until the second callback: the
    /// first can ask for the device's whole buffer, see
    /// [`PlayoutShared::on_callback`]).
    last_ns: AtomicU64,
    last_frames: AtomicU32,
    /// Frames the callbacks have read from the ring since it was attached.
    consumed: AtomicU64,
}

type Garbage = Box<dyn Any + Send>;

/// Remote audio this playout pulls itself: after each pull of libwebrtc's
/// playout clock ([`PlayoutShared::set_puller`]), the 10 ms each stream
/// decoded is waiting in it.
pub trait PulledSource: Send {
    /// Moves what the last pull delivered into `out` (48 kHz mono);
    /// returns how many samples.
    fn drain(&mut self, out: &mut Producer<f32>) -> usize;
}

/// Pulls 10 ms from every remote stream; false when none is playing.
pub type Puller = Box<dyn FnMut() -> bool + Send>;

/// Most pulls one mix step may make (normally one per 10 ms).
const MAX_PULLS_PER_STEP: u32 = 3;

/// What one pull delivers per source: 10 ms at 48 kHz.
const PULL_SAMPLES: usize = RATE as usize / 100;

enum Cmd {
    Add(Box<Slot>),
    Remove(u64),
    RenderSink(Option<RenderSink>),
    Puller(Option<Puller>),
    Cue(Box<CueSound>),
}

/// A short sound played once over everything else (a push-to-talk cue), and how far it has
/// played. Boxed on the control side, so it goes back as garbage without an allocation here.
struct CueSound {
    samples: Arc<[f32]>,
    at: usize,
}

/// The dip statistics behind a source's adaptive target.
struct Targeter {
    bins: [f32; DIP_BINS],
    lift: f32,
    window_min: usize,
    window_pulled: usize,
    window_concealed: u64,
    window_short: bool,
    target: usize,
}

impl Targeter {
    fn new(floor: usize) -> Self {
        Self {
            bins: [0.0; DIP_BINS],
            lift: 0.0,
            window_min: usize::MAX,
            window_pulled: 0,
            window_concealed: 0,
            window_short: false,
            target: floor,
        }
    }

    /// One pull: `fill` after it, the mean fill, samples pulled and the
    /// stretcher's running concealment count. Returns the target.
    fn update(
        &mut self,
        fill: usize,
        fill_mean: f32,
        pulled: usize,
        concealed: u64,
        short: bool,
    ) -> usize {
        self.window_min = self.window_min.min(fill);
        self.window_pulled += pulled;
        self.window_short |= short;
        if self.window_pulled < RATE as usize / 100 {
            return self.target;
        }
        let ms = RATE as f32 / 1000.0;
        let concealed_now = concealed.saturating_sub(self.window_concealed);
        let dip = (fill_mean - self.window_min as f32).max(0.0) + concealed_now as f32;
        for b in self.bins.iter_mut() {
            *b *= DIP_FORGET;
        }
        let bin = ((dip / ms) as usize).min(DIP_BINS - 1);
        self.bins[bin] += 1.0 - DIP_FORGET;
        let total: f32 = self.bins.iter().sum();
        let mut above = 0.0;
        let mut q_bins = 0;
        for (k, &b) in self.bins.iter().enumerate().rev() {
            above += b;
            if above > (1.0 - DIP_QUANTILE) * total {
                q_bins = k + 1;
                break;
            }
        }
        self.lift *= LIFT_DECAY;
        if self.window_short {
            self.lift = self.lift.max(dip + TARGET_MARGIN_MS * ms);
        }
        let want = (q_bins as f32 * ms + TARGET_MARGIN_MS * ms).max(self.lift);
        self.target = (want as usize).clamp(FLOOR, (TARGET_MAX_MS * ms) as usize);
        self.window_min = usize::MAX;
        self.window_pulled = 0;
        self.window_concealed = concealed;
        self.window_short = false;
        self.target
    }
}

struct Slot {
    id: u64,
    kind: SourceKind,
    rx: Consumer<f32>,
    /// A pulled source and the producer end of its own ring.
    pulled: Option<(Box<dyn PulledSource>, Producer<f32>)>,
    /// The pulled source delivered on the last pull.
    live: bool,
    gain: Arc<AtomicU32>,
    /// Gain currently applied (ramped toward the target).
    g: f32,
    primed: bool,
    stretch: Stretcher,
    plan: Plan,
    /// Mean fill (samples), see [`FILL_MEAN_S`].
    fill_mean: f32,
    excess_age: f32,
    targeter: Targeter,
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
    pub(crate) timing: DeviceTiming,
    epoch: Instant,
    stop: AtomicBool,
    worker: Mutex<Option<Thread>>,
}

impl PlayoutShared {
    pub fn new(device_rate: u32) -> Arc<Self> {
        let (tx, rx) = RingBuffer::new(256);
        let (garbage_tx, garbage) = RingBuffer::new(256);
        Arc::new(Self {
            state: Mutex::new(Playout::new(device_rate, rx, garbage_tx)),
            ctl: Mutex::new(Control { tx, garbage }),
            next_id: AtomicU64::new(1),
            params: PlayoutParams {
                master_volume: AtomicU32::new(1f32.to_bits()),
                deafened: AtomicBool::new(false),
            },
            stats: PlayoutStats::default(),
            timing: DeviceTiming::default(),
            epoch: Instant::now(),
            stop: AtomicBool::new(false),
            worker: Mutex::new(None),
        })
    }

    pub(crate) fn now_ns(&self) -> u64 {
        self.epoch.elapsed().as_nanos() as u64
    }

    /// A device ring for an output stream at `device_rate`.
    pub fn device_ring(device_rate: u32) -> (Producer<f32>, Consumer<f32>) {
        RingBuffer::new((device_rate * DEVICE_RING_MS / 1000) as usize)
    }

    /// Starts the playout thread.
    pub fn spawn_worker(self: &Arc<Self>) -> std::io::Result<std::thread::JoinHandle<()>> {
        let me = self.clone();
        let handle = std::thread::Builder::new()
            .name("flux-voice-playout".into())
            .spawn(move || me.run_worker())?;
        *self.worker.lock() = Some(handle.thread().clone());
        Ok(handle)
    }

    /// Asks the playout thread to exit.
    pub fn stop_worker(&self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.worker.lock().as_ref() {
            t.unpark();
        }
    }

    pub(crate) fn worker_thread(&self) -> Option<Thread> {
        self.worker.lock().clone()
    }

    /// Called by the device callback after it took `frames` frames
    /// (`got` of them from the ring).
    pub(crate) fn on_callback(&self, frames: usize, got: usize) {
        let t = &self.timing;
        // A stream's first callback can ask for the device's whole buffer
        // rather than one period (WASAPI fills all of it before it starts:
        // 22 ms against a 10 ms period). That is not the period, so it does
        // not size the renders, and what the prefill could not cover is the
        // stream starting, not this thread being late.
        let first = t.last_ns.load(Ordering::Acquire) == 0;
        if !first {
            t.last_frames.store(frames as u32, Ordering::Relaxed);
        }
        t.consumed.fetch_add(got as u64, Ordering::AcqRel);
        t.last_ns.store(self.now_ns().max(1), Ordering::Release);
        if got < frames && !first {
            self.stats.device_underruns.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Hands the playout a new output stream's ring. Call after the old
    /// stream is dropped and before the new one starts.
    pub fn attach(&self, device_rate: u32, ring: Producer<f32>, buffer_frames: Option<u32>) {
        let frames = buffer_frames.unwrap_or(device_rate / 100).max(1);
        {
            let mut st = self.state.lock();
            st.reconfigure(device_rate);
            st.out = Some(ring);
            st.written = 0;
            st.drain_commands();
            // The first callback finds its buffer ready.
            let first = (frames + device_rate * DEVICE_MARGIN_MS / 1000) as usize;
            st.render(first, &self.params, &self.stats);
        }
        let t = &self.timing;
        t.rate.store(device_rate, Ordering::Relaxed);
        t.announced_frames.store(frames, Ordering::Relaxed);
        t.last_ns.store(0, Ordering::Relaxed);
        t.last_frames.store(0, Ordering::Relaxed);
        t.consumed.store(0, Ordering::Relaxed);
        t.attached.store(true, Ordering::Release);
        self.collect_garbage();
        if let Some(w) = self.worker.lock().as_ref() {
            w.unpark();
        }
    }

    /// The output stream is gone.
    pub fn detach(&self) {
        self.timing.attached.store(false, Ordering::Release);
        self.state.lock().out = None;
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
            pulled: None,
            live: false,
            gain,
            g,
            primed: false,
            stretch: Stretcher::new(),
            plan: Plan::default(),
            fill_mean: 0.0,
            excess_age: 0.0,
            targeter: Targeter::new(FLOOR),
        })));
        (id, tx)
    }

    /// Adds remote audio that the playout pulls on the device clock.
    pub fn add_pulled_source(&self, gain: Arc<AtomicU32>, source: Box<dyn PulledSource>) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = RingBuffer::new(RATE as usize * SOURCE_RING_MS / 1000);
        let g = f32::from_bits(gain.load(Ordering::Relaxed));
        self.send(Cmd::Add(Box::new(Slot {
            id,
            kind: SourceKind::Remote,
            rx,
            pulled: Some((source, tx)),
            live: false,
            gain,
            g,
            primed: true,
            stretch: Stretcher::new(),
            plan: Plan::default(),
            fill_mean: 0.0,
            excess_age: 0.0,
            targeter: Targeter::new(0),
        })));
        id
    }

    /// Hands over (or takes back) libwebrtc's remote audio clock: with a
    /// puller, remote audio advances only when this playout pulls it.
    pub fn set_puller(&self, puller: Option<Puller>) {
        self.send(Cmd::Puller(puller));
    }

    pub fn remove_source(&self, id: u64) {
        self.send(Cmd::Remove(id));
    }

    /// Where the far-end mix goes as the echo canceller's reference.
    pub fn set_render_sink(&self, sink: Option<RenderSink>) {
        self.send(Cmd::RenderSink(sink));
    }

    /// Plays `samples` (48 kHz mono) once, from the next render on, over everything else: a
    /// push-to-talk cue. It goes to the echo reference with the far end, so the canceller takes it
    /// out of the microphone; master volume and deafen apply to it as to the rest. A new one cuts
    /// off one still playing.
    pub fn play_cue(&self, samples: Arc<[f32]>) {
        self.stats.cues.fetch_add(1, Ordering::Relaxed);
        self.send(Cmd::Cue(Box::new(CueSound { samples, at: 0 })));
    }

    /// Renders at least `frames` device frames into the attached ring now
    /// (tests; the playout thread does this on its own).
    #[cfg(test)]
    pub fn render_frames(&self, frames: usize) -> usize {
        let mut st = self.state.lock();
        st.drain_commands();
        let n = st.render(frames, &self.params, &self.stats);
        drop(st);
        self.collect_garbage();
        n
    }

    fn send(&self, cmd: Cmd) {
        let mut ctl = self.ctl.lock();
        while let Ok(g) = ctl.garbage.pop() {
            drop(g);
        }
        if let Err(rtrb::PushError::Full(cmd)) = ctl.tx.push(cmd) {
            // Nothing has drained the queue for a long time, so the playout
            // thread is not running: apply directly.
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

    /// No device: apply commands and let sources start afresh later
    /// instead of piling up audio nobody hears.
    fn idle(&self) {
        let mut st = self.state.lock();
        st.drain_commands();
        // No device: remote audio is still pulled (and dropped) so NetEq
        // does not pile it up.
        st.pull_remote(0, &self.stats);
        for s in st.slots.iter_mut() {
            let n = s.rx.slots();
            if n > 0 {
                if let Ok(chunk) = s.rx.read_chunk(n) {
                    chunk.commit_all();
                }
            }
            s.primed = false;
            s.stretch.reset();
        }
        // A cue is for the moment it was played: not for a device that comes later.
        if let Some(cue) = st.cue.take() {
            st.dispose(cue);
        }
        drop(st);
        self.collect_garbage();
    }

    /// The playout thread: renders just in time for each device callback.
    fn run_worker(self: Arc<Self>) {
        let got = rt::promote_current_thread(RtParams {
            period: Duration::from_millis(10),
            computation: Duration::from_millis(2),
            constraint: Duration::from_millis(5),
        });
        log::info!("playout thread: {got}");
        let mut lead_us = LEAD_START_US;
        let mut seen_short = self.stats.device_underruns.load(Ordering::Relaxed);
        let mut clean_since = Instant::now();
        let mut frames_max = 0u32;
        let mut was_attached = false;
        while !self.stop.load(Ordering::Acquire) {
            let t = &self.timing;
            if !t.attached.load(Ordering::Acquire) {
                was_attached = false;
                self.idle();
                std::thread::park_timeout(Duration::from_millis(10));
                continue;
            }
            if !was_attached {
                was_attached = true;
                frames_max = 0;
            }
            let rate = t.rate.load(Ordering::Relaxed).max(1);
            frames_max = frames_max.max(t.last_frames.load(Ordering::Relaxed));
            let frames = if frames_max > 0 {
                frames_max
            } else {
                t.announced_frames.load(Ordering::Relaxed)
            } as u64;
            let period_us = frames * 1_000_000 / rate as u64;
            let floor_us = lead_floor_us(period_us);
            lead_us = lead_us.max(floor_us);

            // A short ring means this thread was late: render further ahead.
            let short = self.stats.device_underruns.load(Ordering::Relaxed);
            if short != seen_short {
                seen_short = short;
                lead_us = (lead_us + 1_000).min(period_us as u32 + READ_AHEAD_MAX_US);
                clean_since = Instant::now();
            } else if clean_since.elapsed() > Duration::from_secs(10) && lead_us > floor_us {
                lead_us = (lead_us - 500).max(floor_us);
                clean_since = Instant::now();
            }
            self.stats.lead_us.store(lead_us, Ordering::Relaxed);

            // Frames the ring should hold when the next callback comes: one
            // callback, the margin, and any read-ahead beyond a period.
            let extra_us = (lead_us as u64).saturating_sub(period_us);
            let need = frames
                + (rate * DEVICE_MARGIN_MS / 1000) as u64
                + extra_us * rate as u64 / 1_000_000;
            let last_ns = t.last_ns.load(Ordering::Acquire);
            let now = self.now_ns();
            let due = if last_ns == 0 {
                0
            } else {
                (last_ns + period_us * 1_000).saturating_sub(lead_us as u64 * 1_000)
            };
            if now >= due {
                let mut st = self.state.lock();
                st.drain_commands();
                let fill = st
                    .written
                    .saturating_sub(t.consumed.load(Ordering::Acquire));
                if fill < need {
                    st.render((need - fill) as usize, &self.params, &self.stats);
                }
                drop(st);
                self.collect_garbage();
                // Until the next callback wakes this thread.
                std::thread::park_timeout(Duration::from_micros(period_us.max(1_000)));
            } else {
                std::thread::park_timeout(Duration::from_nanos(due - now));
            }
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

    /// Feeds the fill error of one block (seconds; `None` without sources)
    /// and returns the relative resampling ratio. Above 1 the output is
    /// stretched (sources drain slower), below 1 sources drain faster.
    fn update(&mut self, err_s: Option<f32>, dt: f32) -> f64 {
        // The buffer error obeys e'' + KP e' + KI e = 0: KI = KP^2 / 4 makes
        // it critically damped (no slow oscillation of latency and pitch),
        // settling in about 25 s. The smoothing (250 ms) hides the 10 ms
        // sawtooth of block arrivals. Errors past 8 ms (a concealment, a
        // target change) belong to the stretcher: they are clamped and not
        // integrated, so they do not wind the loop up.
        const KP: f32 = 0.3;
        const KI: f32 = KP * KP / 4.0;
        const INTEGRAL_MAX: f32 = 0.002 / KI;
        let alpha = (dt / 0.25).min(1.0);
        match err_s {
            Some(e) => {
                let clamped = e.clamp(-DRIFT_ERR_MAX_S, DRIFT_ERR_MAX_S);
                self.err += alpha * (clamped - self.err);
                if e.abs() < DRIFT_ERR_MAX_S {
                    self.integral =
                        (self.integral + self.err * dt).clamp(-INTEGRAL_MAX, INTEGRAL_MAX);
                }
            }
            None => self.err *= 1.0 - alpha,
        }
        let adj = (KP * self.err + KI * self.integral) as f64;
        self.rel = (1.0 - adj).clamp(1.0 - MAX_DRIFT, 1.0 + MAX_DRIFT);
        self.rel
    }
}

struct Playout {
    device_rate: u32,
    /// The attached device ring and the frames written to it.
    out: Option<Producer<f32>>,
    written: u64,
    /// Boxed so a removed slot goes back to the control side as garbage
    /// (`Box<dyn Any>`) without an allocation on the audio thread.
    #[allow(clippy::vec_box)]
    slots: Vec<Box<Slot>>,
    cmd_rx: Consumer<Cmd>,
    garbage_tx: Producer<Garbage>,
    sink: Option<RenderSink>,
    puller: Option<Puller>,
    /// The push-to-talk cue playing, if one is.
    cue: Option<Box<CueSound>>,
    resampler: SincFixedOut<f32>,
    /// 48 kHz samples the current render pulls from each source: a new
    /// source starts once it holds its target plus this.
    render_pull: usize,
    /// 48 kHz scratch: everything audible, the far end alone, one source.
    mix: Vec<f32>,
    far: Vec<f32>,
    src: Vec<f32>,
    /// Device-rate output of one step.
    chunk: Vec<f32>,
    master: f32,
    limiter: Limiter,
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
    let chunk = ((device_rate as f32 * CHUNK_MS / 1000.0) as usize).max(16);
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
    ((chunk / min_ratio).ceil() as usize + sinc_params().sinc_len + 8).min(stretch::MAX_BLOCK)
}

impl Playout {
    fn new(device_rate: u32, cmd_rx: Consumer<Cmd>, garbage_tx: Producer<Garbage>) -> Self {
        let resampler = make_resampler(device_rate);
        let max_in = max_input(&resampler, device_rate);
        let max_out = resampler.output_frames_max();
        Self {
            device_rate,
            out: None,
            written: 0,
            slots: Vec::with_capacity(MAX_SOURCES),
            cmd_rx,
            garbage_tx,
            sink: None,
            puller: None,
            cue: None,
            resampler,
            render_pull: 0,
            mix: vec![0.0; max_in],
            far: vec![0.0; max_in],
            src: vec![0.0; max_in],
            chunk: vec![0.0; max_out],
            master: 1.0,
            limiter: Limiter::new(LIMIT_CEILING, 1.0, LIMIT_RELEASE_S, max_in),
            drift: Drift::new(),
        }
    }

    fn reconfigure(&mut self, device_rate: u32) {
        if device_rate != self.device_rate {
            self.resampler = make_resampler(device_rate);
            let max_in = max_input(&self.resampler, device_rate);
            self.mix = vec![0.0; max_in];
            self.far = vec![0.0; max_in];
            self.src = vec![0.0; max_in];
            self.chunk = vec![0.0; self.resampler.output_frames_max()];
            self.limiter = Limiter::new(LIMIT_CEILING, 1.0, LIMIT_RELEASE_S, max_in);
            self.device_rate = device_rate;
        } else {
            self.resampler.reset();
        }
        self.drift = Drift::new();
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
            Cmd::Puller(puller) => {
                if let Some(old) = std::mem::replace(&mut self.puller, puller) {
                    self.dispose(Box::new(SendPuller(old)));
                }
            }
            Cmd::Cue(cue) => {
                if let Some(old) = self.cue.replace(cue) {
                    self.dispose(old);
                }
            }
        }
    }

    /// Mixes the next `need` samples of the cue playing into what is heard and into the echo
    /// reference, the far end's, so the canceller takes it out of the microphone.
    fn mix_cue(&mut self, need: usize) {
        let Some(cue) = self.cue.as_mut() else {
            return;
        };
        let n = (cue.samples.len() - cue.at).min(need);
        for (i, &v) in cue.samples[cue.at..cue.at + n].iter().enumerate() {
            self.mix[i] += v;
            self.far[i] += v;
        }
        cue.at += n;
        if cue.at >= cue.samples.len() {
            if let Some(done) = self.cue.take() {
                self.dispose(done);
            }
        }
    }

    /// Pulls remote audio until every pulled source that is delivering
    /// holds `need` samples (one pull when nothing delivers yet), at most
    /// [`MAX_PULLS_PER_STEP`] pulls.
    fn pull_remote(&mut self, need: usize, stats: &PlayoutStats) {
        let Some(puller) = self.puller.as_mut() else {
            return;
        };
        if !self.slots.iter().any(|s| s.pulled.is_some()) {
            return;
        }
        for _ in 0..MAX_PULLS_PER_STEP {
            let mut any_live = false;
            let mut short = false;
            for s in self.slots.iter().filter(|s| s.pulled.is_some() && s.live) {
                any_live = true;
                short |= s.rx.slots() < need.max(1);
            }
            if any_live && !short {
                break;
            }
            if !puller() {
                break;
            }
            let mut delivered = false;
            for s in self.slots.iter_mut() {
                if let Some((source, tx)) = s.pulled.as_mut() {
                    let n = source.drain(tx);
                    s.live = n > 0;
                    delivered |= n > 0;
                }
            }
            if !delivered {
                break;
            }
        }
        // Pulled only when short, a source ends a step with less than one
        // pull left over. More can only have arrived outside the pulls (a
        // stream's first frames, queued before its slot was added, or
        // libwebrtc's timer handing over): it would be latency for the
        // rest of the call, so the oldest of it goes.
        for s in self.slots.iter_mut().filter(|s| s.pulled.is_some()) {
            let excess = s.rx.slots().saturating_sub(need + PULL_SAMPLES);
            if excess > 0 {
                if let Ok(chunk) = s.rx.read_chunk(excess) {
                    chunk.commit_all();
                    stats
                        .trimmed_samples
                        .fetch_add(excess as u64, Ordering::Relaxed);
                }
            }
        }
    }

    /// Renders at least `frames` device frames into the device ring (fewer
    /// if it fills up). Returns how many were written.
    fn render(&mut self, frames: usize, params: &PlayoutParams, stats: &PlayoutStats) -> usize {
        let mut produced = 0;
        self.render_pull = frames * RATE as usize / self.device_rate.max(1) as usize;
        while produced < frames {
            let room = self.out.as_ref().map_or(0, |o| o.slots());
            if room < self.chunk.len() {
                break;
            }
            let n = self.produce_chunk(params, stats);
            if let Some(out) = self.out.as_mut() {
                if let Ok(w) = out.write_chunk_uninit(n) {
                    w.fill_from_iter(self.chunk[..n].iter().copied());
                }
            }
            self.written += n as u64;
            produced += n;
        }
        produced
    }

    /// Mixes one block at 48 kHz and resamples it to the device rate;
    /// returns how many device frames it left in `self.chunk`.
    fn produce_chunk(&mut self, params: &PlayoutParams, stats: &PlayoutStats) -> usize {
        let need = self.resampler.input_frames_next().min(self.mix.len());
        let fill_err = self.mix_sources(need, stats);
        self.mix_cue(need);

        // Master volume (0 while deafened), ramped across the block.
        let target = params.master();
        let start = self.master;
        if target != 1.0 || start != 1.0 {
            let step = (target - start) / need.max(1) as f32;
            for i in 0..need {
                let g = start + step * (i + 1) as f32;
                self.mix[i] *= g;
                self.far[i] *= g;
            }
            self.master = target;
        }

        // The limiter on the total, applied to the far mix too so the echo
        // reference stays exactly what is played.
        if self
            .limiter
            .process(&mut self.mix[..need], &mut self.far[..need])
        {
            stats.limited_blocks.fetch_add(1, Ordering::Relaxed);
        }

        if let Some(sink) = &mut self.sink {
            sink.push(&self.far[..need]);
        }

        let dt = need as f32 / RATE as f32;
        let Self {
            resampler,
            mix,
            chunk,
            ..
        } = self;
        let n = match resampler.process_into_buffer(&[&mix[..need]], &mut [&mut chunk[..]], None) {
            Ok((_, n)) => n,
            Err(_) => {
                // Cannot happen with the buffers sized by `max_input`; play
                // silence rather than stale samples if it ever does.
                chunk.fill(0.0);
                chunk.len()
            }
        };
        let rel = self.drift.update(fill_err, dt);
        let _ = self.resampler.set_resample_ratio_relative(rel, true);
        stats
            .drift_ppm
            .store(((rel - 1.0) * 1e6) as i32, Ordering::Relaxed);
        n
    }

    /// Pulls `need` samples from every primed source through its stretcher
    /// into `mix` (and remote ones into `far`), updates each source's
    /// target and plan, and returns the remote sources' mean fill error
    /// (seconds) for the drift loop.
    fn mix_sources(&mut self, need: usize, stats: &PlayoutStats) -> Option<f32> {
        self.pull_remote(need, stats);
        self.mix[..need].fill(0.0);
        self.far[..need].fill(0.0);
        let ms = RATE as f32 / 1000.0;
        let dt = need as f32 / RATE as f32;
        let mut remote_err = 0.0f64;
        let mut remote_n = 0u32;
        let mut loop_err = None;
        let mut pulled_n = 0u32;
        let (mut fill_sum, mut target_sum) = (0.0f64, 0.0f64);
        for slot in self.slots.iter_mut() {
            if slot.pulled.is_some() && !slot.live && slot.rx.slots() < need {
                continue; // not delivering (yet, or any more)
            }
            if !slot.primed {
                if slot.rx.slots() < slot.targeter.target + self.render_pull.max(need) {
                    continue;
                }
                slot.primed = true;
                slot.fill_mean = slot.rx.slots() as f32;
                // Until its dips are known, a new source's target covers a
                // whole render (a device that takes 20 ms at once dips that
                // far); the lift fades like any other.
                slot.targeter.lift = slot
                    .targeter
                    .lift
                    .max((self.render_pull + ms_to_samples(TARGET_MARGIN_MS)) as f32);
            }
            let before = slot.stretch.stats;
            slot.plan.resume_fill = slot.targeter.target;
            slot.stretch
                .pull(&mut slot.rx, &mut self.src[..need], &mut slot.plan);
            let after = slot.stretch.stats;
            let short = after.events > before.events;
            if short {
                stats.underruns.fetch_add(1, Ordering::Relaxed);
            }
            let concealed = after.concealed - before.concealed;
            let removed = after.removed - before.removed;
            let inserted = after.inserted - before.inserted;
            stats
                .concealed_samples
                .fetch_add(concealed, Ordering::Relaxed);
            stats.trimmed_samples.fetch_add(removed, Ordering::Relaxed);
            stats
                .inserted_samples
                .fetch_add(inserted, Ordering::Relaxed);

            let g_target = f32::from_bits(slot.gain.load(Ordering::Relaxed)).clamp(0.0, 4.0);
            let g_step = (g_target - slot.g) / need.max(1) as f32;
            let remote = slot.kind == SourceKind::Remote;
            for (i, &s) in self.src[..need].iter().enumerate() {
                let v = s * (slot.g + g_step * (i + 1) as f32);
                self.mix[i] += v;
                if remote {
                    self.far[i] += v;
                }
            }
            slot.g = g_target;

            if slot.pulled.is_some() {
                // On the device clock: nothing to hold or correct.
                let fill = slot.rx.slots();
                fill_sum += fill as f64;
                pulled_n += 1;
                continue;
            }

            // Fill bookkeeping: a removal or insertion moves the level at
            // once, so the mean follows it instead of lagging behind.
            let fill = slot.rx.slots();
            slot.fill_mean += inserted as f32 - removed as f32;
            slot.fill_mean += (dt / FILL_MEAN_S).min(1.0) * (fill as f32 - slot.fill_mean);
            let target = slot
                .targeter
                .update(fill, slot.fill_mean, need, after.concealed, short);
            let excess = slot.fill_mean - target as f32;
            slot.plan.flush = if excess > FLUSH_MS * ms {
                (excess - EXCESS_MS * ms) as usize
            } else {
                0
            };
            if excess > EXCESS_MS * ms {
                slot.plan.remove = (excess - 2.0 * ms) as usize;
                slot.excess_age += dt;
            } else if excess < 2.0 * ms {
                slot.plan.remove = 0;
                slot.excess_age = 0.0;
            }
            slot.plan.urgent = slot.excess_age > URGENT_AFTER_S;
            slot.plan.insert = if -excess > DEFICIT_MS * ms && !slot.stretch.concealing() {
                (-excess - 2.0 * ms) as usize
            } else {
                0
            };

            if !slot.stretch.concealing() {
                let err = slot.fill_mean as f64 - target as f64;
                match slot.kind {
                    SourceKind::Remote => {
                        remote_err += err;
                        remote_n += 1;
                        fill_sum += slot.fill_mean as f64;
                        target_sum += target as f64;
                    }
                    SourceKind::Loopback => loop_err = Some(err),
                }
            }
        }
        if remote_n + pulled_n > 0 {
            let n = (remote_n + pulled_n) as f64;
            let to_us = |v: f64| (v / n * 1e6 / RATE as f64) as u32;
            stats.buffer_us.store(to_us(fill_sum), Ordering::Relaxed);
            stats.target_us.store(to_us(target_sum), Ordering::Relaxed);
        }
        let err = if remote_n > 0 {
            Some(remote_err / remote_n as f64)
        } else {
            loop_err
        };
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

    /// A playout with a device ring attached, as the device thread does.
    fn setup(rate: u32) -> (Arc<PlayoutShared>, Consumer<f32>) {
        let p = PlayoutShared::new(rate);
        let (tx, rx) = PlayoutShared::device_ring(rate);
        p.attach(rate, tx, Some(rate / 100));
        (p, rx)
    }

    /// One device callback: render what it takes, then take it.
    fn play(p: &PlayoutShared, rx: &mut Consumer<f32>, out: &mut [f32]) {
        let have = rx.slots();
        if have < out.len() {
            p.render_frames(out.len() - have);
        }
        let chunk = rx.read_chunk(out.len()).unwrap();
        let (a, b) = chunk.as_slices();
        out[..a.len()].copy_from_slice(a);
        out[a.len()..].copy_from_slice(b);
        chunk.commit_all();
    }

    /// Streams `signal` into `tx` in 10 ms blocks while a device at `rate`
    /// takes 10 ms per callback; returns what it played.
    fn stream(
        p: &PlayoutShared,
        rx: &mut Consumer<f32>,
        tx: &mut Producer<f32>,
        signal: &[f32],
        rate: u32,
    ) -> Vec<f32> {
        let mut heard = Vec::new();
        let mut out = vec![0.0; rate as usize / 100];
        for block in signal.chunks(480) {
            push_all(tx, block);
            play(p, rx, &mut out);
            heard.extend_from_slice(&out);
        }
        heard
    }

    #[test]
    fn mixes_sources_with_their_gains_at_48k() {
        let (p, mut rx) = setup(RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        let (_, mut b) = p.add_source(SourceKind::Remote, gain(0.5));
        let mut out = vec![0.0; 480];
        for _ in 0..30 {
            push_all(&mut a, &[0.2; 480]);
            push_all(&mut b, &[0.2; 480]);
            play(&p, &mut rx, &mut out);
        }
        // 0.2 + 0.1 once both play.
        assert!(
            out.iter().all(|&v| (v - 0.3).abs() < 1e-3),
            "{:?}",
            &out[..8]
        );
        assert_eq!(p.stats.underruns.load(Ordering::Relaxed), 0);
        assert_eq!(p.stats.limited_blocks.load(Ordering::Relaxed), 0);
    }

    /// A remote stream behind libwebrtc's playout clock: each pull of the
    /// clock decodes the next 10 ms of a 100 Hz tone into it.
    struct FakeNetEq {
        pending: Arc<parking_lot::Mutex<Vec<f32>>>,
    }

    impl PulledSource for FakeNetEq {
        fn drain(&mut self, out: &mut Producer<f32>) -> usize {
            let block = std::mem::take(&mut *self.pending.lock());
            push_all(out, &block);
            block.len()
        }
    }

    /// The clock puller and what it has decoded so far.
    fn fake_clock() -> (Puller, Arc<parking_lot::Mutex<Vec<f32>>>, Arc<AtomicU64>) {
        let pending = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let pulls = Arc::new(AtomicU64::new(0));
        let puller: Puller = Box::new({
            let pending = pending.clone();
            let pulls = pulls.clone();
            move || {
                let n = pulls.fetch_add(1, Ordering::Relaxed);
                pending.lock().extend((0..480).map(|i| {
                    let t = (n * 480 + i) as f32 / 48_000.0;
                    0.1 * (2.0 * std::f32::consts::PI * 100.0 * t).sin()
                }));
                true
            }
        });
        (puller, pending, pulls)
    }

    #[test]
    fn pulled_sources_play_on_the_device_clock_without_a_buffer() {
        for (rate, block_ms) in [(RATE, 10), (RATE, 20), (44_100, 10)] {
            let (p, mut rx) = setup(rate);
            let (puller, pending, pulls) = fake_clock();
            p.set_puller(Some(puller));
            p.add_pulled_source(gain(1.0), Box::new(FakeNetEq { pending }));
            let frames = rate as usize * block_ms / 1000;
            let mut out = vec![0.0; frames];
            let callbacks = 200;
            for _ in 0..callbacks {
                play(&p, &mut rx, &mut out);
            }
            // One 10 ms pull per 10 ms the device plays (less the first
            // callback, rendered at attach before the source existed),
            // nothing concealed or stretched, and less than one pull left
            // over.
            let played_ms = (callbacks * block_ms) as u64;
            let n = pulls.load(Ordering::Relaxed);
            assert!(
                (played_ms / 10 - 2..=played_ms / 10 + 2).contains(&n),
                "{rate} Hz, {block_ms} ms: {n} pulls for {played_ms} ms"
            );
            assert_eq!(p.stats.underruns.load(Ordering::Relaxed), 0);
            assert_eq!(p.stats.inserted_samples.load(Ordering::Relaxed), 0);
            assert_eq!(p.stats.trimmed_samples.load(Ordering::Relaxed), 0);
            assert!(p.stats.buffer_us.load(Ordering::Relaxed) < 10_000);
        }
    }

    #[test]
    fn pulled_audio_comes_out_unchanged() {
        let (p, mut rx) = setup(RATE);
        let (puller, pending, _) = fake_clock();
        p.set_puller(Some(puller));
        p.add_pulled_source(gain(1.0), Box::new(FakeNetEq { pending }));
        let mut heard = Vec::new();
        let mut out = vec![0.0; 480];
        for _ in 0..50 {
            play(&p, &mut rx, &mut out);
            heard.extend_from_slice(&out);
        }
        // The tone at full level and continuous across blocks: no gap,
        // repeat or concealment (the limiter leaves this level alone).
        let tail = &heard[heard.len() - 4800..];
        let peak = tail.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!((0.098..0.102).contains(&peak), "peak {peak}");
        let max_step = 2.0 * std::f32::consts::PI * 100.0 * 0.1 / 48_000.0;
        for w in tail.windows(2) {
            assert!((w[1] - w[0]).abs() < max_step * 1.1, "discontinuity {w:?}");
        }
    }

    #[test]
    fn audio_queued_before_the_first_pull_is_not_kept_as_latency() {
        let (p, mut rx) = setup(RATE);
        let (puller, pending, _) = fake_clock();
        // 100 ms the stream decoded before its slot existed.
        pending.lock().extend(std::iter::repeat_n(0.05f32, 4800));
        p.set_puller(Some(puller));
        p.add_pulled_source(gain(1.0), Box::new(FakeNetEq { pending }));
        let mut out = vec![0.0; 480];
        for _ in 0..20 {
            play(&p, &mut rx, &mut out);
        }
        assert!(p.stats.trimmed_samples.load(Ordering::Relaxed) >= 4800 - 960);
        assert!(p.stats.buffer_us.load(Ordering::Relaxed) < 10_000);
    }

    #[test]
    fn without_a_device_remote_audio_is_still_pulled() {
        let p = PlayoutShared::new(RATE);
        let (puller, pending, pulls) = fake_clock();
        p.set_puller(Some(puller));
        p.add_pulled_source(gain(1.0), Box::new(FakeNetEq { pending }));
        for _ in 0..5 {
            p.idle();
        }
        assert_eq!(pulls.load(Ordering::Relaxed), 5);
    }

    #[test]
    fn deafen_silences_and_ramps() {
        let (p, mut rx) = setup(RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        let mut out = vec![0.0; 480];
        let mut heard = Vec::new();
        for k in 0..60 {
            if k == 30 {
                p.params.set_deafened(true);
            }
            push_all(&mut a, &[0.3; 480]);
            play(&p, &mut rx, &mut out);
            heard.extend_from_slice(&out);
        }
        // Heard until deafened, silent from the block after the ramp, though it keeps coming.
        assert!(heard[25 * 480..30 * 480]
            .iter()
            .all(|&v| (v - 0.3).abs() < 1e-3));
        assert!(heard[32 * 480..].iter().all(|&v| v.abs() < 1e-6));
    }

    /// A push-to-talk cue plays once, over what else plays, and is in the
    /// echo reference with the far end, so the canceller takes it back out
    /// of the microphone.
    #[test]
    fn a_cue_plays_once_and_is_an_echo_reference() {
        let (p, mut rx) = setup(RATE);
        p.play_cue(vec![0.25f32; 960].into());
        let mut heard = Vec::new();
        let mut reference = Vec::new();
        let mut out = vec![0.0; 480];
        for _ in 0..8 {
            play(&p, &mut rx, &mut out);
            heard.extend_from_slice(&out);
            reference.push(p.state.lock().far[0]);
        }
        // 20 ms of it (the resampler's filter softens its edges), then nothing.
        let loud = heard.iter().filter(|&&v| (v - 0.25).abs() < 0.01).count();
        assert!((880..=960).contains(&loud), "{loud} samples of the cue");
        assert!(heard[heard.len() - 960..].iter().all(|v| v.abs() < 1e-3));
        assert!(reference.contains(&0.25), "{reference:?}");
        assert_eq!(*reference.last().unwrap(), 0.0);
        assert_eq!(p.stats.cues.load(Ordering::Relaxed), 1);

        // Deafened (master volume 0, once its ramp is through), it is silent
        // like everything else.
        p.params.set_deafened(true);
        for _ in 0..2 {
            play(&p, &mut rx, &mut out);
        }
        p.play_cue(vec![0.25f32; 960].into());
        for _ in 0..8 {
            play(&p, &mut rx, &mut out);
            assert!(out.iter().all(|v| v.abs() < 1e-3));
        }
    }

    #[test]
    fn loopback_is_heard_but_not_an_echo_reference() {
        let (p, mut rx) = setup(RATE);
        let (_, mut lb) = p.add_source(SourceKind::Loopback, gain(1.0));
        let (_, mut far) = p.add_source(SourceKind::Remote, gain(1.0));
        push_all(&mut lb, &[0.25; 4800]);
        push_all(&mut far, &[0.0; 4800]);
        let mut out = vec![0.0; 2400];
        play(&p, &mut rx, &mut out);
        assert!(out[1200..].iter().all(|&v| (v - 0.25).abs() < 1e-3));
        // The echo reference holds the far end's silence, not the user's own voice.
        assert!(p.state.lock().far.iter().all(|&v| v == 0.0));
    }

    #[test]
    fn resamples_to_44k1() {
        let (p, mut rx) = setup(44_100);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        // 1 kHz tone at 48 kHz.
        let tone: Vec<f32> = (0..48_000)
            .map(|i| 0.5 * (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / 48_000.0).sin())
            .collect();
        let heard = stream(&p, &mut rx, &mut a, &tone, 44_100);
        // Count zero crossings over the last 500 ms: 1 kHz -> ~500.
        let tail = &heard[heard.len() - 22_050..];
        let crossings = tail
            .windows(2)
            .filter(|w| w[0] <= 0.0 && w[1] > 0.0)
            .count();
        assert!(
            (495..=505).contains(&crossings),
            "{crossings} rising crossings"
        );
        assert_eq!(p.stats.underruns.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn drift_loop_holds_the_target() {
        // Producer slightly faster than the device (+300 ppm): without
        // correction the buffer would grow by ~0.3 ms per second.
        let (p, mut rx) = setup(RATE);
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
            play(&p, &mut rx, &mut out);
        }
        let fill_ms = p.stats.buffer_us.load(Ordering::Relaxed) as f32 / 1000.0;
        let target_ms = p.stats.target_us.load(Ordering::Relaxed) as f32 / 1000.0;
        let ppm = p.stats.drift_ppm.load(Ordering::Relaxed);
        assert!(
            (fill_ms - target_ms).abs() < 3.0,
            "fill {fill_ms} target {target_ms}"
        );
        assert!((-450..=-150).contains(&ppm), "drift {ppm} ppm");
        assert_eq!(p.stats.underruns.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn a_shortfall_is_concealed_lifts_the_target_and_it_relaxes() {
        let (p, mut rx) = setup(RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        let tone: Vec<f32> = (0..480 * 2100)
            .map(|i| 0.3 * (2.0 * std::f32::consts::PI * 200.0 * i as f32 / 48_000.0).sin())
            .collect();
        let mut out = vec![0.0; 480];
        let mut pos = 0;
        push_all(&mut a, &tone[..960]);
        pos += 960;
        let mut heard = Vec::new();
        for k in 0..1500 {
            // Blocks 300-302 arrive 30 ms late, all at once.
            if !(300..303).contains(&k) {
                let n = if k == 303 { 4 * 480 } else { 480 };
                push_all(&mut a, &tone[pos..pos + n]);
                pos += n;
            }
            play(&p, &mut rx, &mut out);
            heard.extend_from_slice(&out);
        }
        let events = p.stats.underruns.load(Ordering::Relaxed);
        assert!((1..=2).contains(&events), "{events} shortfalls");
        assert!(p.stats.concealed_samples.load(Ordering::Relaxed) > 0);
        // Never silent while the source played: no 5 ms hole after the start.
        let hole = heard[4800..]
            .windows(240)
            .any(|w| w.iter().all(|v| v.abs() < 1e-4));
        assert!(!hole, "a silent gap");
        // 12 s later the target is back near its floor.
        let target_ms = p.stats.target_us.load(Ordering::Relaxed) as f32 / 1000.0;
        assert!(target_ms < 16.0, "target {target_ms} ms");
    }

    #[test]
    fn excess_is_removed_by_stretching_not_cut() {
        let (p, mut rx) = setup(RATE);
        let (_, mut a) = p.add_source(SourceKind::Remote, gain(1.0));
        // 300 ms backlog of quiet-then-tone audio, then steady blocks.
        let mut backlog = vec![0.0f32; 4800];
        backlog.extend((0..9600).map(|i| 0.3 * (i as f32 * 0.05).sin()));
        push_all(&mut a, &backlog);
        let mut out = vec![0.0; 480];
        for _ in 0..400 {
            push_all(&mut a, &[0.0; 480]);
            play(&p, &mut rx, &mut out);
        }
        assert!(p.stats.trimmed_samples.load(Ordering::Relaxed) > 9_000);
        let fill_ms = p.stats.buffer_us.load(Ordering::Relaxed) as f32 / 1000.0;
        assert!(fill_ms < 25.0, "fill {fill_ms} ms");
        assert_eq!(p.stats.underruns.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn the_first_callback_does_not_set_the_period() {
        let (p, _rx) = setup(RATE);
        // WASAPI's first callback takes the whole buffer, more than was prefilled.
        p.on_callback(1056, 600);
        assert_eq!(p.timing.last_frames.load(Ordering::Relaxed), 0);
        assert_eq!(p.stats.device_underruns.load(Ordering::Relaxed), 0);
        p.on_callback(480, 480);
        assert_eq!(p.timing.last_frames.load(Ordering::Relaxed), 480);
        p.on_callback(480, 200);
        assert_eq!(p.stats.device_underruns.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn the_lead_floor_is_the_period_only_on_windows() {
        let floor = lead_floor_us(10_000);
        if cfg!(windows) {
            assert_eq!(floor, 10_000);
            assert_eq!(lead_floor_us(500), LEAD_MIN_US);
        } else {
            assert_eq!(floor, LEAD_MIN_US);
        }
    }
}
