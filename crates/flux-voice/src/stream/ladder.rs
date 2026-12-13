//! How the stream gives way when the network or the encoder can't carry it
//! (docs/STREAMING.md, "Encoding" and "Quality"): bitrate first, then the content mode's
//! second choice. **Motion** holds the frame rate and steps the resolution down a rung;
//! **Detail** holds the resolution and lowers the frame rate, stepping down a rung only when
//! even a few frames a second would not fit. Steps up wait until the estimate has had room
//! for the bigger picture for a while, so the stream does not flap.
//!
//! A step down costs a keyframe and a blurrier picture for seconds, so it waits for a
//! sustained shortfall: not for the bandwidth estimator settling in the first seconds, a
//! keyframe's overshoot, or a dip that recovers. A step up comes as soon as the estimate has
//! held room for the bigger rung for a couple of seconds.
//!
//! Pure logic: the pipeline feeds it the network's target and the encoder's time per frame
//! and applies what it returns.

use std::time::{Duration, Instant};

use flux_stream::{Codec, ContentMode};

/// Lowest frame rate Detail mode goes to before giving up resolution.
pub const MIN_DETAIL_FPS: u32 = 5;
/// How long the estimate must sit below the current rung's floor before a step down.
const DOWN_AFTER: Duration = Duration::from_secs(2);
/// Under this share of the floor the picture suffers badly (and the low-latency encoder starts
/// dropping frames to meet the target): a step down after `FAR_AFTER` instead.
const FAR_BELOW: f64 = 0.5;
const FAR_AFTER: Duration = Duration::from_secs(1);
/// The first seconds, while the bandwidth estimator settles (an ICE route change resets it,
/// viewers joining ask for keyframes): no step down for bandwidth at all, and even far below
/// the floor only once it has lasted `STARTUP_FAR_AFTER`.
const STARTUP: Duration = Duration::from_secs(4);
const STARTUP_FAR_AFTER: Duration = Duration::from_millis(2500);
/// How long it must leave room for the next rung up (with `UP_HEADROOM`) before a step up.
const UP_AFTER: Duration = Duration::from_secs(2);
const UP_HEADROOM: f64 = 1.15;
/// After a keyframe (a new rung, a viewer joining) the low-latency encoder may drop a frame or
/// two to pay for it: drops in this window do not count.
const DROP_GRACE: Duration = Duration::from_secs(2);
/// Frames the encoder must drop in one second (outside the grace), or drops in this many
/// seconds in a row, before they cost a rung.
const DROPS_PER_SECOND: u64 = 3;
const DROP_SECONDS: u32 = 2;
/// How long the encoder must run over its time budget before it is given less to do.
const SLOW_AFTER: Duration = Duration::from_secs(1);
/// After the encoder was too slow for a rung, how long before trying it again.
const SPEED_HOLD: Duration = Duration::from_secs(30);
/// Share of the frame interval the encoder may use.
const SPEED_BUDGET: f64 = 0.85;
/// Encode times count only in a second with at least 1/this of the target frame rate.
const SPEED_MIN_RATE_DIV: u32 = 2;
/// Share of the encoder's measured throughput a starting rung may use.
const START_BUDGET: f64 = 0.95;

/// Bits per pixel per frame below which a rung looks worse than the next one down, at 60 fps
/// (screen content; HEVC needs about a third less than H.264 for the same picture).
fn bpp_floor(codec: Codec) -> f64 {
    match codec {
        Codec::H264 => 0.035,
        Codec::Hevc => 0.024,
        Codec::Av1 => 0.020,
    }
}

/// The bitrate a rung needs at `fps`: more frames share more of their content, so the need
/// grows slower than the frame rate.
pub fn floor_bps(codec: Codec, w: u32, h: u32, fps: u32) -> u64 {
    let at60 = bpp_floor(codec) * w as f64 * h as f64 * 60.0;
    (at60 * (fps.max(1) as f64 / 60.0).powf(0.6)) as u64
}

/// The highest frame rate `bps` carries at `w` x `h` (inverse of [`floor_bps`]).
fn fps_for(codec: Codec, w: u32, h: u32, bps: u64) -> f64 {
    let at60 = bpp_floor(codec) * w as f64 * h as f64 * 60.0;
    60.0 * (bps as f64 / at60).powf(1.0 / 0.6)
}

/// The rungs below a capture size: 1440, 1080, 720, 540 and 360 lines at its aspect ratio,
/// with even sizes.
pub fn rungs(width: u32, height: u32) -> Vec<(u32, u32)> {
    let mut out = vec![(width & !1, height & !1)];
    for lines in [1440u32, 1080, 720, 540, 360] {
        // Compare on the short side, so portrait windows step too.
        let short = width.min(height);
        if lines >= short {
            continue;
        }
        let s = lines as f64 / short as f64;
        let w = ((width as f64 * s).round() as u32 & !1).max(2);
        let h = ((height as f64 * s).round() as u32 & !1).max(2);
        out.push((w, h));
    }
    out
}

/// What holds the stream under its preset (its size, frame rate and bitrate), for the stream's
/// stats: the readout says why, not just what.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Held {
    /// Nothing: the preset's size, frame rate and bitrate.
    #[default]
    No,
    /// The network's estimate (the streamer's own upload to the server).
    Bandwidth,
    /// The server's stream upload budget over the copies it sends (`set_upload_cap`).
    UploadCap,
    /// The hardware encoder could not keep up with a bigger size.
    EncoderSpeed,
    /// The hardware encoder dropped frames to hold the bitrate.
    EncoderDrops,
    /// No encoder session opens at the bigger sizes (NVENC's H.264 stops at 4096 wide).
    NoEncoder,
}

impl Held {
    pub fn as_str(self) -> &'static str {
        match self {
            Held::No => "",
            Held::Bandwidth => "bandwidth",
            Held::UploadCap => "upload",
            Held::EncoderSpeed => "encoder",
            Held::EncoderDrops => "drops",
            Held::NoEncoder => "noEncoder",
        }
    }
}

/// The lower simulcast layer below a stream of `size` at `fps` (docs/STREAMING.md, "Layers"):
/// its size and bitrate, or none for a stream of 540 lines or fewer. The largest rung of at most
/// 720 lines (360 below a 720p stream) whose floor ([`floor_bps`]) fits 1.75 times over in
/// [`LOW_LAYER_MAX_BPS`] and a third of the stream's own bitrate, at twice its floor or that room.
///
/// It is what a viewer whose connection can't carry the stream gets instead: with one layer the
/// server can only keep sending it, and a viewer held to 12 Mbit/s by its downlink (or the
/// streamer's home upload) froze for the whole of a 30 s run at 1080p60 and 12 Mbps (0.2 frames
/// a second shown, 27% of packets lost, 33 keyframe requests that every other viewer paid for
/// too), one at 6 Mbit/s never showed a frame.
pub fn low_layer(
    codec: Codec,
    size: (u32, u32),
    fps: u32,
    stream_bps: u64,
) -> Option<((u32, u32), u64)> {
    let short = size.0.min(size.1);
    if short <= 540 {
        return None;
    }
    let lines = if short > 720 { 720 } else { 360 };
    let room = LOW_LAYER_MAX_BPS.min(stream_bps / 3);
    let fits: Vec<(u32, u32)> = rungs(size.0, size.1)
        .into_iter()
        .filter(|&(w, h)| w.min(h) <= lines)
        .collect();
    let floor = |&(w, h): &(u32, u32)| floor_bps(codec, w, h, fps);
    let pick = fits
        .iter()
        .find(|r| floor(r) * 7 / 4 <= room)
        .or(fits.last())
        .copied()?;
    Some((pick, (2 * floor(&pick)).min(room).max(LOW_LAYER_MIN_BPS)))
}

/// The most the lower simulcast layer spends: what a viewer on a slow connection still carries.
pub const LOW_LAYER_MAX_BPS: u64 = 4_500_000;
const LOW_LAYER_MIN_BPS: u64 = 600_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    None,
    /// New encoder target, same session.
    Rate {
        bps: u64,
        fps: u32,
    },
    /// A new rung: a new session at this size (a keyframe).
    Resize {
        width: u32,
        height: u32,
        bps: u64,
        fps: u32,
    },
}

pub struct Ladder {
    mode: ContentMode,
    codec: Codec,
    rungs: Vec<(u32, u32)>,
    rung: usize,
    max_fps: u32,
    fps: u32,
    /// The preset's bitrate: the most the stream ever spends.
    cap_bps: u64,
    /// The home upload each copy of the stream may use (0: no limit; [`Ladder::set_upload_cap`]).
    upload_cap_bps: u64,
    /// The network's latest estimate.
    target_bps: u64,
    below_since: Option<Instant>,
    above_since: Option<Instant>,
    slow_since: Option<Instant>,
    /// The encoder was too slow above this rung until then.
    speed_floor: Option<(usize, Instant)>,
    /// What the encoder actually produced over the last second (0: not known yet).
    output_bps: u64,
    started: Instant,
    /// The last keyframe: a new rung's session, or one a viewer asked for.
    last_key: Instant,
    /// Seconds in a row with encoder drops outside the grace.
    drop_seconds: u32,
    /// Why the stream is below its first rung or frame rate (the last step down's reason).
    stepped: Held,
    /// Sizes no encoder opened at were given up (the first rung is then smaller than the
    /// capture).
    gave_up: bool,
    /// The frame rate the stream started at (the preset's).
    target_fps: u32,
}

impl Ladder {
    /// `start_rung` is the first rung the encoder is expected to keep up with.
    pub fn new(
        mode: ContentMode,
        codec: Codec,
        size: (u32, u32),
        fps: u32,
        cap_bps: u64,
        start_rung: usize,
    ) -> Ladder {
        let rungs = rungs(size.0, size.1);
        let rung = start_rung.min(rungs.len() - 1);
        Ladder {
            mode,
            codec,
            rungs,
            rung,
            max_fps: fps.max(1),
            fps: fps.max(1),
            cap_bps,
            upload_cap_bps: 0,
            target_bps: cap_bps,
            below_since: None,
            above_since: None,
            slow_since: None,
            speed_floor: (rung > 0).then(|| (rung, Instant::now() + SPEED_HOLD)),
            output_bps: 0,
            started: Instant::now(),
            last_key: Instant::now(),
            drop_seconds: 0,
            stepped: if rung > 0 {
                Held::EncoderSpeed
            } else {
                Held::No
            },
            gave_up: false,
            target_fps: fps.max(1),
        }
    }

    /// What holds the stream under its preset now.
    pub fn held(&self) -> Held {
        if self.rung > 0 || self.fps < self.target_fps {
            return self.stepped;
        }
        if self.gave_up {
            return Held::NoEncoder;
        }
        // Within 3% of the preset's bitrate counts as at it (WebRTC's share for the top layer
        // comes out a little under the publication's ceiling).
        if self.bps() * 100 < self.cap_bps * 97 {
            if self.upload_cap_bps != 0 && self.upload_cap_bps <= self.target_bps {
                return Held::UploadCap;
            }
            return Held::Bandwidth;
        }
        Held::No
    }

    /// The reason a step down for the network's estimate (or the upload cap) has.
    fn network_reason(&self) -> Held {
        if self.upload_cap_bps != 0 && self.upload_cap_bps <= self.target_bps {
            Held::UploadCap
        } else {
            Held::Bandwidth
        }
    }

    /// A keyframe went out (a new rung's first frame is one already).
    pub fn on_keyframe(&mut self, now: Instant) {
        self.last_key = now;
    }

    /// The encoder's output over the last second.
    pub fn set_output(&mut self, bps: u64) {
        self.output_bps = bps;
    }

    /// Whether the encoder is pressing against `target`: content that needs less than the
    /// target looks the same at any lower target above what it uses, so it gives nothing up.
    fn constrained(&self, target: u64) -> bool {
        self.output_bps == 0 || self.output_bps * 10 >= target * 8
    }

    /// Whether a shortfall that began at `since` (`far`: far below the floor) has lasted long
    /// enough for a step down.
    fn sustained(&self, since: Instant, far: bool, now: Instant) -> bool {
        let lasted = now.duration_since(since);
        if now.duration_since(self.started) < STARTUP {
            far && lasted >= STARTUP_FAR_AFTER
        } else if far {
            lasted >= FAR_AFTER
        } else {
            lasted >= DOWN_AFTER
        }
    }

    pub fn size(&self) -> (u32, u32) {
        self.rungs[self.rung]
    }

    pub fn fps(&self) -> u32 {
        self.fps
    }

    /// What the encoder runs at: the network's target within the preset's ceiling and the
    /// upload cap.
    pub fn bps(&self) -> u64 {
        self.target_bps.min(self.cap())
    }

    /// The most the encoder may spend: the preset's bitrate, or the upload cap below it.
    fn cap(&self) -> u64 {
        match self.upload_cap_bps {
            0 => self.cap_bps,
            upload => upload.min(self.cap_bps),
        }
    }

    /// The home upload each copy of the stream may use, in bits a second (0: no limit): the
    /// server's stream upload budget over the copies the server sends (docs/STREAMING.md,
    /// "Upload"). The publisher's own estimate can't see it: its path to the server is the LAN,
    /// while every remote viewer's copy goes out through the home's upload. It counts as the
    /// network's estimate does, so below a rung's floor the stream gives way as the mode says.
    pub fn set_upload_cap(&mut self, bps: u64, now: Instant) -> Change {
        if bps == self.upload_cap_bps {
            return Change::None;
        }
        self.upload_cap_bps = bps;
        self.on_target(self.target_bps, now)
    }

    fn floor(&self, rung: usize, fps: u32) -> u64 {
        let (w, h) = self.rungs[rung];
        floor_bps(self.codec, w, h, fps)
    }

    fn resize(&mut self, rung: usize, now: Instant) -> Change {
        self.rung = rung;
        self.below_since = None;
        self.above_since = None;
        self.slow_since = None;
        self.drop_seconds = 0;
        // The new session starts with a keyframe.
        self.last_key = now;
        let (width, height) = self.size();
        Change::Resize {
            width,
            height,
            bps: self.bps(),
            fps: self.fps,
        }
    }

    fn speed_blocked(&self, rung: usize, now: Instant) -> bool {
        matches!(self.speed_floor, Some((floor, until)) if rung < floor && now < until)
    }

    /// The target changed size (a window resized): rungs for its new shape, so every size keeps
    /// it. A stream at its first rung stays there (the new size), one stepped down goes to the
    /// rung nearest the lines it had. A new session (a keyframe).
    pub fn set_source(&mut self, size: (u32, u32), now: Instant) -> Change {
        let lines = {
            let (w, h) = self.size();
            w.min(h)
        };
        let was_first = self.rung == 0;
        self.rungs = rungs(size.0, size.1);
        let rung = if was_first {
            0
        } else {
            self.rungs
                .iter()
                .position(|&(w, h)| w.min(h) <= lines)
                .unwrap_or(self.rungs.len() - 1)
        };
        self.speed_floor = None;
        self.gave_up = false;
        self.resize(rung, now)
    }

    /// The preset's bitrate.
    pub fn preset_bps(&self) -> u64 {
        self.cap_bps
    }

    /// No encoder session opens at the current size (a hardware limit: most H.264 encoders,
    /// NVENC's included, stop at 4096 pixels wide, short of a 5120x1440 display). Drops this
    /// rung and every larger one for the rest of the stream and moves to the next one down.
    /// False on the smallest rung.
    pub fn give_up_size(&mut self) -> bool {
        if self.rung + 1 >= self.rungs.len() {
            return false;
        }
        self.rungs.drain(..=self.rung);
        self.rung = 0;
        self.gave_up = true;
        self.below_since = None;
        self.above_since = None;
        self.slow_since = None;
        // It named a rung by index, and every rung it could hold back is gone.
        self.speed_floor = None;
        true
    }

    /// The network's estimate changed (or was repeated).
    pub fn on_target(&mut self, bps: u64, now: Instant) -> Change {
        self.target_bps = bps;
        // The upload cap counts as a lower estimate (the preset's ceiling, always above rung 0's
        // floor, never decides a rung).
        let bps = match self.upload_cap_bps {
            0 => bps,
            upload => bps.min(upload),
        };
        let last = self.rungs.len() - 1;
        match self.mode {
            ContentMode::Motion => {
                let floor = self.floor(self.rung, self.fps);
                if bps < floor && self.rung < last && self.constrained(bps) {
                    let since = *self.below_since.get_or_insert(now);
                    let far = (bps as f64) < floor as f64 * FAR_BELOW;
                    if self.sustained(since, far, now) {
                        self.stepped = self.network_reason();
                        return self.resize(self.rung + 1, now);
                    }
                } else {
                    self.below_since = None;
                }
                if self.rung > 0 && !self.speed_blocked(self.rung - 1, now) {
                    let up = self.floor(self.rung - 1, self.fps);
                    if bps as f64 >= up as f64 * UP_HEADROOM {
                        let since = *self.above_since.get_or_insert(now);
                        if now.duration_since(since) >= UP_AFTER {
                            return self.resize(self.rung - 1, now);
                        }
                    } else {
                        self.above_since = None;
                    }
                }
            }
            ContentMode::Detail => {
                let (w, h) = self.size();
                let fits = fps_for(self.codec, w, h, bps).floor() as u32;
                let constrained = self.constrained(bps);
                if fits < MIN_DETAIL_FPS && self.rung < last && constrained {
                    let since = *self.below_since.get_or_insert(now);
                    if self.sustained(since, false, now) {
                        self.stepped = self.network_reason();
                        return self.resize(self.rung + 1, now);
                    }
                } else {
                    self.below_since = None;
                }
                let want = if constrained {
                    fits.clamp(MIN_DETAIL_FPS, self.max_fps)
                } else {
                    self.max_fps
                };
                if want < self.fps {
                    self.fps = want;
                    self.above_since = None;
                    self.stepped = self.network_reason();
                } else if want > self.fps {
                    let since = *self.above_since.get_or_insert(now);
                    if now.duration_since(since) >= UP_AFTER / 2 {
                        self.fps = want;
                        self.above_since = None;
                    }
                }
                // Full frame rate with room for the next rung: go back up.
                if self.fps == self.max_fps
                    && self.rung > 0
                    && !self.speed_blocked(self.rung - 1, now)
                {
                    let up = self.floor(self.rung - 1, MIN_DETAIL_FPS * 2);
                    if bps >= up {
                        return self.resize(self.rung - 1, now);
                    }
                }
            }
        }
        Change::Rate {
            bps: self.bps(),
            fps: self.fps,
        }
    }

    /// The hardware encoder dropped frames in the last second to stay within the target (the
    /// low-latency encoder skips frames rather than overshoot): give up resolution (Motion) or
    /// frame rate (Detail), as frames come first, once the drops are more than a keyframe's
    /// passing cost (`DROP_GRACE`, `DROPS_PER_SECOND`, `DROP_SECONDS`).
    pub fn on_encoder_drops(&mut self, dropped: u64, now: Instant) -> Change {
        if dropped == 0 || now.duration_since(self.last_key) < DROP_GRACE {
            self.drop_seconds = 0;
            return Change::None;
        }
        self.drop_seconds += 1;
        if dropped < DROPS_PER_SECOND && self.drop_seconds < DROP_SECONDS {
            return Change::None;
        }
        self.drop_seconds = 0;
        self.below_since = None;
        self.stepped = Held::EncoderDrops;
        match self.mode {
            ContentMode::Motion if self.rung + 1 < self.rungs.len() => {
                // Not straight back up while the estimate stays where it is.
                self.above_since = Some(now);
                self.resize(self.rung + 1, now)
            }
            _ => {
                let fps = (self.fps * 3 / 4).max(MIN_DETAIL_FPS);
                if fps < self.fps {
                    self.fps = fps;
                    self.above_since = Some(now);
                    Change::Rate {
                        bps: self.bps(),
                        fps,
                    }
                } else {
                    Change::None
                }
            }
        }
    }

    /// The encoder's time per frame over the last second, as throughput (a frame's own time
    /// over the frames it encodes at once, or what it got through when it fell behind), and how
    /// many frames it encoded in that second.
    ///
    /// Only a second with frames coming near the target rate counts. A still screen sends a few
    /// frames a second, and a GPU that idle drops its clocks: an NVIDIA RTX 5090 at 5120x1440
    /// took 7 to 14 ms a frame at 7 fps (video clock 615 MHz) and 6.4 ms at full rate, so judging
    /// it then stepped every still stream down a size within seconds.
    pub fn on_encode_time(&mut self, mean_us: u32, frames: u32, now: Instant) -> Change {
        if mean_us == 0 {
            return Change::None;
        }
        if frames.saturating_mul(SPEED_MIN_RATE_DIV) < self.fps {
            self.slow_since = None;
            return Change::None;
        }
        let budget = SPEED_BUDGET * 1e6 / self.fps as f64;
        if (mean_us as f64) <= budget {
            self.slow_since = None;
            return Change::None;
        }
        let since = *self.slow_since.get_or_insert(now);
        if now.duration_since(since) < SLOW_AFTER {
            return Change::None;
        }
        self.slow_since = None;
        self.stepped = Held::EncoderSpeed;
        match self.mode {
            ContentMode::Motion if self.rung + 1 < self.rungs.len() => {
                self.speed_floor = Some((self.rung + 1, now + SPEED_HOLD));
                self.resize(self.rung + 1, now)
            }
            _ => {
                // Detail (or the smallest rung): fewer frames instead.
                let fps = ((1e6 / mean_us as f64) * SPEED_BUDGET).floor() as u32;
                let fps = fps.clamp(MIN_DETAIL_FPS, self.max_fps);
                if fps < self.fps {
                    self.fps = fps;
                    self.max_fps = fps;
                    return Change::Rate {
                        bps: self.bps(),
                        fps,
                    };
                }
                Change::None
            }
        }
    }
}

/// The first rung an encoder that takes `ns_per_pixel` keeps up with at `fps`. The figure is
/// the encoder's throughput with frames in flight together (`encoder_caps`), so the rung may
/// use nearly all of it: if other load slows the encoder, frames it cannot take make the
/// ladder step down within a second or two.
pub fn start_rung(sizes: &[(u32, u32)], fps: u32, ns_per_pixel: f64) -> usize {
    let budget_ns = START_BUDGET * 1e9 / fps.max(1) as f64;
    sizes
        .iter()
        .position(|(w, h)| *w as f64 * *h as f64 * ns_per_pixel <= budget_ns)
        .unwrap_or(sizes.len().saturating_sub(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(base: Instant, ms: u64) -> Instant {
        base + Duration::from_millis(ms)
    }

    #[test]
    fn rungs_follow_the_aspect_ratio() {
        assert_eq!(
            rungs(2560, 1440),
            vec![
                (2560, 1440),
                (1920, 1080),
                (1280, 720),
                (960, 540),
                (640, 360)
            ]
        );
        let r = rungs(3456, 2234);
        assert_eq!(r[0], (3456, 2234));
        assert_eq!(r[1], (2228, 1440));
        assert_eq!(rungs(1280, 720), vec![(1280, 720), (960, 540), (640, 360)]);
    }

    #[test]
    fn a_size_no_encoder_opens_is_given_up_for_good() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::H264,
            (5120, 1440),
            144,
            40_000_000,
            0,
        );
        assert_eq!(l.size(), (5120, 1440));
        assert!(l.give_up_size());
        assert_eq!(l.size(), (3840, 1080));
        // A plentiful estimate never climbs back to the size that would not open.
        for ms in (0..20_000).step_by(500) {
            assert!(!matches!(
                l.on_target(200_000_000, t(base, ms)),
                Change::Resize { .. }
            ));
        }
        assert_eq!(l.size(), (3840, 1080));
        // Down to the smallest rung, then nothing left to give up.
        while l.give_up_size() {}
        assert_eq!(l.size(), (1280, 360));
        assert!(!l.give_up_size());
    }

    /// Every remote viewer's copy goes out through the home upload, which the publisher's own
    /// estimate (its path to the server is the LAN) never sees. The upload cap holds the encoder
    /// under it whatever the estimate, and a cap far under a rung's floor costs a rung, as a low
    /// estimate would.
    #[test]
    fn the_upload_cap_holds_the_encoder_under_it() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::H264,
            (3620, 1018),
            60,
            20_000_000,
            0,
        );
        let rate = |bps| Change::Rate { bps, fps: 60 };
        // The LAN carries anything: the preset's 20 Mbps.
        assert_eq!(l.on_target(150_000_000, t(base, 0)), rate(20_000_000));
        // A 24 Mbps budget over two copies: 12 each, and the estimate doesn't lift it.
        assert_eq!(l.set_upload_cap(12_000_000, t(base, 100)), rate(12_000_000));
        assert_eq!(l.on_target(150_000_000, t(base, 200)), rate(12_000_000));
        assert_eq!(l.set_upload_cap(12_000_000, t(base, 300)), Change::None);
        // Three copies: 8 Mbps, above this size's floor (7.7 Mbps), so the same size.
        assert_eq!(l.set_upload_cap(8_000_000, t(base, 400)), rate(8_000_000));
        assert_eq!(l.on_target(150_000_000, t(base, 4_000)), rate(8_000_000));
        assert_eq!(l.size(), (3620, 1018));
        // Ten: 2.4 Mbps, far under the floor, while the encoder uses all of it: a rung down after
        // a second.
        l.set_output(2_400_000);
        assert_eq!(l.set_upload_cap(2_400_000, t(base, 4_100)), rate(2_400_000));
        assert_eq!(
            l.on_target(150_000_000, t(base, 5_200)),
            Change::Resize {
                width: 2560,
                height: 720,
                bps: 2_400_000,
                fps: 60
            }
        );
        // The viewers gone, no cap: back up once the room has held for two seconds.
        assert_eq!(l.set_upload_cap(0, t(base, 5_300)), rate(20_000_000));
        assert!(matches!(
            l.on_target(150_000_000, t(base, 7_400)),
            Change::Resize {
                width: 3620,
                height: 1018,
                ..
            }
        ));
    }

    #[test]
    fn motion_holds_the_frame_rate_and_steps_resolution() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::H264,
            (2560, 1440),
            60,
            20_000_000,
            0,
        );
        // Plenty: just a new rate.
        assert_eq!(
            l.on_target(18_000_000, t(base, 0)),
            Change::Rate {
                bps: 18_000_000,
                fps: 60
            }
        );
        // Under 1440p's floor (7.7 Mbps) while the estimator settles: held.
        for ms in [100, 1200, 3200] {
            assert!(matches!(
                l.on_target(6_000_000, t(base, ms)),
                Change::Rate { .. }
            ));
        }
        // Still there once the start is over: a rung down.
        assert_eq!(
            l.on_target(6_000_000, t(base, 4100)),
            Change::Resize {
                width: 1920,
                height: 1080,
                bps: 6_000_000,
                fps: 60
            }
        );
        // Far below (under half of 1080p's 4.4 Mbps): the next rung after a second.
        assert!(matches!(
            l.on_target(1_000_000, t(base, 4200)),
            Change::Rate { .. }
        ));
        assert!(matches!(
            l.on_target(1_000_000, t(base, 5300)),
            Change::Resize {
                width: 1280,
                height: 720,
                ..
            }
        ));
        // Back up once the room has held for two seconds.
        assert!(matches!(
            l.on_target(20_000_000, t(base, 6000)),
            Change::Rate { .. }
        ));
        assert!(matches!(
            l.on_target(20_000_000, t(base, 7000)),
            Change::Rate { .. }
        ));
        assert!(matches!(
            l.on_target(20_000_000, t(base, 8100)),
            Change::Resize {
                width: 1920,
                height: 1080,
                ..
            }
        ));
        assert_eq!(l.fps(), 60);
        // A dip that recovers costs nothing.
        assert!(matches!(
            l.on_target(3_000_000, t(base, 9000)),
            Change::Rate { .. }
        ));
        assert!(matches!(
            l.on_target(9_000_000, t(base, 10_000)),
            Change::Rate { .. }
        ));
        // Two seconds under the floor (not far under) cost a rung.
        for ms in [11_000, 12_000] {
            assert!(matches!(
                l.on_target(3_000_000, t(base, ms)),
                Change::Rate { .. }
            ));
        }
        assert!(matches!(
            l.on_target(3_000_000, t(base, 13_100)),
            Change::Resize {
                width: 1280,
                height: 720,
                ..
            }
        ));
    }

    #[test]
    fn content_that_needs_less_keeps_its_resolution() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::H264,
            (1920, 1080),
            60,
            12_000_000,
            0,
        );
        // A still page uses 1 Mbps of a 3 Mbps target: under 1080p's floor, nothing to gain.
        l.set_output(1_000_000);
        for s in 0..10 {
            assert!(matches!(
                l.on_target(3_000_000, t(base, s * 1000)),
                Change::Rate { .. }
            ));
        }
        // Once it presses against the target, the floor applies.
        l.set_output(2_900_000);
        let _ = l.on_target(3_000_000, t(base, 10_000));
        assert!(matches!(
            l.on_target(3_000_000, t(base, 11_100)),
            Change::Rate { .. }
        ));
        assert!(matches!(
            l.on_target(3_000_000, t(base, 12_100)),
            Change::Resize {
                width: 1280,
                height: 720,
                ..
            }
        ));
    }

    #[test]
    fn detail_gives_up_frames_before_resolution() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Detail,
            Codec::Hevc,
            (2560, 1440),
            60,
            20_000_000,
            0,
        );
        match l.on_target(2_000_000, t(base, 0)) {
            Change::Rate { fps, .. } => assert!((MIN_DETAIL_FPS..60).contains(&fps), "{fps}"),
            c => panic!("{c:?}"),
        }
        assert_eq!(l.size(), (2560, 1440));
        // Not even a few frames fit: one rung down, once the start has settled.
        let _ = l.on_target(150_000, t(base, 100));
        assert!(matches!(
            l.on_target(150_000, t(base, 3200)),
            Change::Rate { .. }
        ));
        assert!(matches!(
            l.on_target(150_000, t(base, 4100)),
            Change::Resize {
                width: 1920,
                height: 1080,
                ..
            }
        ));
    }

    #[test]
    fn frames_the_encoder_drops_cost_resolution_or_frame_rate() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::H264,
            (1920, 1080),
            120,
            18_000_000,
            0,
        );
        assert_eq!(l.on_encoder_drops(0, t(base, 0)), Change::None);
        // Right after a keyframe (here the session's first): its cost, not a shortfall.
        assert_eq!(l.on_encoder_drops(5, t(base, 1000)), Change::None);
        // One or two drops in a second: not yet.
        assert_eq!(l.on_encoder_drops(1, t(base, 3000)), Change::None);
        assert_eq!(l.on_encoder_drops(0, t(base, 4000)), Change::None);
        assert_eq!(l.on_encoder_drops(2, t(base, 5000)), Change::None);
        // A second second in a row: a rung down.
        assert!(matches!(
            l.on_encoder_drops(1, t(base, 6000)),
            Change::Resize {
                width: 1280,
                height: 720,
                fps: 120,
                ..
            }
        ));
        let mut d = Ladder::new(
            ContentMode::Detail,
            Codec::H264,
            (1920, 1080),
            60,
            12_000_000,
            0,
        );
        // Many at once (past the grace): fewer frames, same resolution.
        assert_eq!(
            d.on_encoder_drops(3, t(base, 2500)),
            Change::Rate {
                bps: 12_000_000,
                fps: 45
            }
        );
        assert_eq!(d.size(), (1920, 1080));
        // A keyframe a viewer asked for opens a new grace.
        d.on_keyframe(t(base, 3000));
        assert_eq!(d.on_encoder_drops(4, t(base, 4000)), Change::None);
    }

    #[test]
    fn encode_times_from_a_still_screen_do_not_cost_a_rung() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::Hevc,
            (5120, 1440),
            144,
            50_000_000,
            0,
        );
        // 7 frames a second from an idle GPU, far over the 144 fps budget: not judged.
        for s in 0..10 {
            assert_eq!(l.on_encode_time(14_000, 7, t(base, s * 1000)), Change::None);
        }
        assert_eq!(l.size(), (5120, 1440));
        // At full rate the same times are too slow.
        assert_eq!(l.on_encode_time(14_000, 140, t(base, 10_000)), Change::None);
        assert!(matches!(
            l.on_encode_time(14_000, 140, t(base, 11_100)),
            Change::Resize { .. }
        ));
    }

    #[test]
    fn a_slow_encoder_gets_a_smaller_rung_and_keeps_it() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::Hevc,
            (3456, 2234),
            120,
            40_000_000,
            0,
        );
        assert_eq!(l.on_encode_time(9_000, 120, t(base, 0)), Change::None);
        assert!(matches!(
            l.on_encode_time(9_000, 120, t(base, 1100)),
            Change::Resize {
                width: 2228,
                height: 1440,
                ..
            }
        ));
        assert_eq!(l.on_encode_time(5_000, 120, t(base, 2000)), Change::None);
        // Bandwidth to spare does not take it back up while the hold lasts.
        for s in 3..20 {
            assert!(matches!(
                l.on_target(40_000_000, t(base, s * 1000)),
                Change::Rate { .. }
            ));
        }
    }

    #[test]
    fn the_readout_says_what_holds_the_stream() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::H264,
            (1920, 1080),
            60,
            12_000_000,
            0,
        );
        assert_eq!(l.held(), Held::No);
        let _ = l.on_target(50_000_000, t(base, 0));
        assert_eq!(l.held(), Held::No);
        // Two copies of a 12 Mbps budget: 6 each.
        let _ = l.set_upload_cap(6_000_000, t(base, 100));
        assert_eq!(l.held(), Held::UploadCap);
        let _ = l.set_upload_cap(0, t(base, 200));
        // The streamer's own upload, then a step down for it.
        l.set_output(1_900_000);
        let _ = l.on_target(2_000_000, t(base, 300));
        assert_eq!(l.held(), Held::Bandwidth);
        assert!(matches!(
            l.on_target(2_000_000, t(base, 4_500)),
            Change::Resize { .. }
        ));
        assert_eq!(l.held(), Held::Bandwidth);
        // A slow encoder at the start, and a size no encoder opens at.
        let s = Ladder::new(
            ContentMode::Motion,
            Codec::Hevc,
            (3456, 2234),
            120,
            40_000_000,
            1,
        );
        assert_eq!(s.held(), Held::EncoderSpeed);
        let mut g = Ladder::new(
            ContentMode::Motion,
            Codec::H264,
            (5120, 1440),
            144,
            40_000_000,
            0,
        );
        assert!(g.give_up_size());
        assert_eq!(g.held(), Held::NoEncoder);
    }

    /// A window resized while it streams: every rung follows its new shape.
    #[test]
    fn a_resized_target_keeps_its_shape_at_every_rung() {
        let base = Instant::now();
        let mut l = Ladder::new(
            ContentMode::Motion,
            Codec::H264,
            (1080, 1080),
            60,
            12_000_000,
            0,
        );
        assert_eq!(l.size(), (1080, 1080));
        // Made 16:9: the new size, not the square it started at.
        assert_eq!(
            l.set_source((1920, 1080), t(base, 100)),
            Change::Resize {
                width: 1920,
                height: 1080,
                bps: 12_000_000,
                fps: 60
            }
        );
        assert_eq!(l.size(), (1920, 1080));
        // A step down, then 21:9: the rung of the same lines at the new shape.
        l.set_output(2_000_000);
        let _ = l.on_target(2_000_000, t(base, 200));
        assert!(matches!(
            l.on_target(2_000_000, t(base, 4_500)),
            Change::Resize { .. }
        ));
        assert_eq!(l.size(), (1280, 720));
        assert!(matches!(
            l.set_source((2520, 1080), t(base, 5_000)),
            Change::Resize {
                width: 1680,
                height: 720,
                ..
            }
        ));
        // A tall window.
        let _ = l.set_source((1080, 1920), t(base, 6_000));
        let (w, h) = l.size();
        assert_eq!(w.min(h), 720);
        assert!(h > w);
    }

    #[test]
    fn the_lower_layer_fits_a_slow_connection() {
        // 1080p60 at 12 Mbps: 1280x720 at about 3.9 Mbps (H.264), 2.7 (HEVC).
        let (size, bps) = low_layer(Codec::H264, (1920, 1080), 60, 12_000_000).unwrap();
        assert_eq!(size, (1280, 720));
        assert!((3_800_000..=3_950_000).contains(&bps), "{bps}");
        let (_, hevc) = low_layer(Codec::Hevc, (1920, 1080), 60, 12_000_000).unwrap();
        assert!(hevc < 2_800_000, "{hevc}");
        // Never more than a third of a stream held low (four copies of a 24 Mbps budget).
        let (_, bps) = low_layer(Codec::H264, (1920, 1080), 60, 6_000_000).unwrap();
        assert_eq!(bps, 2_000_000);
        // 32:9 at 1440p: 720 lines would need 7.7 Mbps, so 540.
        let (size, bps) = low_layer(Codec::H264, (3620, 1018), 60, 20_000_000).unwrap();
        assert_eq!(size.1, 540);
        assert!(bps <= LOW_LAYER_MAX_BPS);
        // 720p: a 360-line layer; 540 lines and under: none.
        assert_eq!(
            low_layer(Codec::H264, (1280, 720), 60, 6_000_000)
                .unwrap()
                .0,
            (640, 360)
        );
        assert_eq!(low_layer(Codec::H264, (960, 540), 60, 3_000_000), None);
        // Source at 144 fps: a smaller layer rather than a costlier one.
        let (size, bps) = low_layer(Codec::H264, (5120, 1440), 144, 50_000_000).unwrap();
        assert!(size.1 <= 540 && bps <= LOW_LAYER_MAX_BPS, "{size:?} {bps}");
    }

    #[test]
    fn the_start_rung_fits_the_encoder() {
        let r = rungs(3456, 2234);
        // HEVC fast mode on an M4 Pro: about 1.2 ns per pixel.
        assert_eq!(start_rung(&r, 60, 1.2), 0);
        assert_eq!(start_rung(&r, 120, 1.2), 1);
        // H.264 in low-latency mode: about 2 ns per pixel, the display's size just fits 60.
        assert_eq!(start_rung(&r, 60, 2.0), 0);
        assert_eq!(start_rung(&r, 120, 2.0), 1);
        assert_eq!(start_rung(&r, 120, 3.0), 2);
    }
}
