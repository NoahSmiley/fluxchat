//! What the encoder probe measures, and how long it keeps it (docs/STREAMING.md, "The encoder
//! probe").
//!
//! The probe opens real encoder sessions and times them: on a Mac starting from 8K, that was two
//! seconds and 340 MB. It goes only as large as the attached displays need now: each display's
//! Source size ([`crate::source_size`], the largest any preset asks for). What it finds is kept
//! for the run and, once the app names a file ([`set_caps_file`]), between runs, for this
//! machine as it is (its model or GPU, the OS and the GPU driver). It measures again when a
//! display needs a larger size than the kept result covers, when the machine changes, and after
//! [`MAX_AGE_SECS`].

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::{Codec, EncoderCaps};

/// Width and height in pixels.
pub(crate) type Size = (u32, u32);

/// The first line of the file. A probe that measures differently changes it, so the results of
/// an older one are measured again.
const FORMAT: &str = "flux-stream encoder caps 1";

/// A kept result is measured again after 30 days, so one taken while something else held the
/// encoder doesn't stay for good.
pub(crate) const MAX_AGE_SECS: u64 = 30 * 24 * 60 * 60;

static FILE: OnceLock<PathBuf> = OnceLock::new();

/// Where the probe's result is kept between runs (the app's cache directory). Without it, it is
/// kept for the run only. The first path given stays.
pub fn set_caps_file(path: PathBuf) {
    let _ = FILE.set(path);
}

fn pixels((w, h): Size) -> u64 {
    u64::from(w) * u64::from(h)
}

fn longest((w, h): Size) -> u32 {
    w.max(h)
}

fn shortest((w, h): Size) -> u32 {
    w.min(h)
}

/// How a backend's encoders take a frame size they were measured at another size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fit {
    /// No more pixels and no longer side (macOS: VideoToolbox opens sessions at sizes the engine
    /// then fails to encode, so `create_encoder` holds sizes to what the probe saw encode; other
    /// shapes fit that way: 3456 x 2234 encodes in H.264 though 2234 > 2160).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    PixelsAndSide,
    /// No more pixels (Windows: a session that won't open at a size says so, and the stream steps
    /// down; the picker compares pixels).
    #[cfg_attr(not(windows), allow(dead_code))]
    Pixels,
}

impl Fit {
    /// Whether frames of `size` fit an encoder measured at `measured`.
    pub(crate) fn fits(self, size: Size, measured: Size) -> bool {
        pixels(size) <= pixels(measured)
            && (self == Fit::Pixels || longest(size) <= longest(measured))
    }
}

/// The smallest size every one of `needs` fits in by pixels and side: their longest side, and
/// enough of the other for the most pixels any of them has. Landscape, even sides.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn cover(needs: &[Size]) -> Option<Size> {
    let long = needs.iter().map(|&s| longest(s)).max()?;
    let most = needs.iter().map(|&s| pixels(s)).max()?;
    let even = |v: u64| u32::try_from(v + (v & 1)).unwrap_or(u32::MAX & !1).max(2);
    let long = even(u64::from(long));
    Some((long, even(most.div_ceil(u64::from(long)))))
}

/// The sizes a probe tries on macOS, largest first: the cover of `needs`, then each of
/// `fallbacks` (largest first) that is smaller than the cover on a side, for an engine that
/// refuses the cover (one that refuses a size refuses any at least as large on both sides). With
/// no needs (no display could be read), all of `fallbacks`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn plan_by_cover(needs: &[Size], fallbacks: &[Size]) -> Vec<Size> {
    let Some(cover) = cover(needs) else {
        return fallbacks.to_vec();
    };
    let mut plan = vec![cover];
    plan.extend(fallbacks.iter().copied().filter(|&f| {
        longest(f) < longest(cover) || shortest(f) < shortest(cover)
    }));
    plan
}

/// The sizes a probe tries on Windows, largest first: `sizes` (largest first) from the smallest
/// with at least the pixels of the largest of `needs`, down. With no needs, or a need larger than
/// all of them, all of `sizes`.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn plan_by_pixels(needs: &[Size], sizes: &[Size]) -> Vec<Size> {
    let Some(most) = needs.iter().map(|&s| pixels(s)).max() else {
        return sizes.to_vec();
    };
    let from = sizes
        .iter()
        .rposition(|&s| pixels(s) >= most)
        .unwrap_or(0);
    sizes[from..].to_vec()
}

/// One probe's result: the machine it was measured on, the size it started from, when (seconds
/// since 1970) and the encoders it found.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Found {
    pub key: String,
    pub start: Size,
    pub at: u64,
    pub caps: Vec<EncoderCaps>,
}

fn codec_name(codec: Codec) -> &'static str {
    match codec {
        Codec::H264 => "h264",
        Codec::Hevc => "hevc",
        Codec::Av1 => "av1",
    }
}

fn codec_named(name: &str) -> Option<Codec> {
    match name {
        "h264" => Some(Codec::H264),
        "hevc" => Some(Codec::Hevc),
        "av1" => Some(Codec::Av1),
        _ => None,
    }
}

/// One line: no line breaks inside.
fn one_line(s: &str) -> String {
    s.replace(['\r', '\n'], " ")
}

impl Found {
    /// The file's text: a line per field, a line per encoder.
    pub(crate) fn to_text(&self) -> String {
        let mut text = format!(
            "{FORMAT}\nkey {}\nstart {} {}\nat {}\n",
            one_line(&self.key),
            self.start.0,
            self.start.1,
            self.at
        );
        for c in &self.caps {
            text.push_str(&format!(
                "cap {} {} {} {} {}\n",
                codec_name(c.codec),
                c.max_width,
                c.max_height,
                c.max_fps,
                one_line(&c.name)
            ));
        }
        text
    }

    /// The result in `text`, or `None` if it isn't this probe's file, whole.
    pub(crate) fn from_text(text: &str) -> Option<Self> {
        let mut lines = text.lines();
        if lines.next()? != FORMAT {
            return None;
        }
        let key = lines.next()?.strip_prefix("key ")?.to_string();
        let mut start = lines.next()?.strip_prefix("start ")?.split(' ');
        let start = (start.next()?.parse().ok()?, start.next()?.parse().ok()?);
        let at = lines.next()?.strip_prefix("at ")?.parse().ok()?;
        let mut caps = Vec::new();
        for line in lines {
            let mut field = line.strip_prefix("cap ")?.splitn(5, ' ');
            caps.push(EncoderCaps {
                codec: codec_named(field.next()?)?,
                max_width: field.next()?.parse().ok()?,
                max_height: field.next()?.parse().ok()?,
                max_fps: field.next()?.parse().ok()?,
                name: field.next().unwrap_or_default().to_string(),
            });
        }
        Some(Self {
            key,
            start,
            at,
            caps,
        })
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// The probe's results for one backend: this run's, and the file's.
pub(crate) struct Memo {
    found: Mutex<Option<Found>>,
}

impl Memo {
    pub(crate) const fn new() -> Self {
        Self {
            found: Mutex::new(None),
        }
    }

    /// The encoders, as a probe trying `plan` (largest first) on the machine `key` would find
    /// them: this run's result if it covers `plan`'s start, else the file's if it is this
    /// machine's, covers it and is under [`MAX_AGE_SECS`] old, else a new probe's (kept in both;
    /// the file only when it found an encoder and the machine has a key).
    pub(crate) fn caps(
        &self,
        key: Option<&str>,
        plan: &[Size],
        fit: Fit,
        probe: impl FnOnce(&[Size]) -> Vec<EncoderCaps>,
    ) -> Vec<EncoderCaps> {
        self.caps_in(FILE.get().map(PathBuf::as_path), key, plan, fit, probe)
    }

    pub(crate) fn caps_in(
        &self,
        file: Option<&Path>,
        key: Option<&str>,
        plan: &[Size],
        fit: Fit,
        probe: impl FnOnce(&[Size]) -> Vec<EncoderCaps>,
    ) -> Vec<EncoderCaps> {
        let Some(&start) = plan.first() else {
            return Vec::new();
        };
        // Held through a probe, so callers at the same time share it.
        let mut found = self.found.lock().unwrap_or_else(PoisonError::into_inner);
        let run_key = key.unwrap_or_default();
        if let Some(f) = found.as_ref() {
            if f.key == run_key && fit.fits(start, f.start) {
                return f.caps.clone();
            }
        }
        let now = now_secs();
        let file = file.filter(|_| key.is_some());
        if let Some(path) = file {
            let kept = std::fs::read_to_string(path)
                .ok()
                .and_then(|text| Found::from_text(&text))
                .filter(|f| {
                    f.key == run_key
                        && !f.caps.is_empty()
                        && fit.fits(start, f.start)
                        && now.abs_diff(f.at) < MAX_AGE_SECS
                });
            if let Some(f) = kept {
                let caps = f.caps.clone();
                *found = Some(f);
                return caps;
            }
        }
        let caps = probe(plan);
        let f = Found {
            key: run_key.to_string(),
            start,
            at: now,
            caps: caps.clone(),
        };
        if let Some(path) = file.filter(|_| !caps.is_empty()) {
            if let Err(e) = write_atomically(path, &f.to_text()) {
                log::warn!(
                    "keeping the encoder probe's result in {}: {e}",
                    path.display()
                );
            }
        }
        *found = Some(f);
        caps
    }
}

/// Writes `text` to a file beside `path`, then moves it there: a reader never sees half of it.
fn write_atomically(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let partial = path.with_extension(format!("{}.part", std::process::id()));
    std::fs::write(&partial, text)?;
    std::fs::rename(&partial, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&partial);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// Today's macOS sizes, largest first.
    const MAC: [Size; 6] = [
        (8192, 4320),
        (7680, 4320),
        (4096, 2304),
        (3840, 2160),
        (2560, 1440),
        (1920, 1080),
    ];
    const WINDOWS: [Size; 4] = [(3840, 2160), (2560, 1440), (1920, 1080), (1280, 720)];

    fn cap(codec: Codec, (w, h): Size, fps: u32) -> EncoderCaps {
        EncoderCaps {
            codec,
            max_width: w,
            max_height: h,
            max_fps: fps,
            name: format!("{codec:?} engine"),
        }
    }

    /// A file of its own under the system's temporary directory, removed when dropped.
    struct TempFile(PathBuf);

    impl TempFile {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "flux-stream-caps-{}-{name}/encoder-caps.txt",
                std::process::id()
            ));
            let _ = std::fs::remove_file(&path);
            Self(path)
        }
    }

    impl Drop for TempFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
            if let Some(dir) = self.0.parent() {
                let _ = std::fs::remove_dir(dir);
            }
        }
    }

    #[test]
    fn a_mac_probes_from_its_own_display_not_from_8k() {
        // The M4 Pro's panel: one size, measured as it is.
        let panel = crate::source_size(3456, 2234);
        assert_eq!(panel, (3456, 2234));
        assert_eq!(
            plan_by_cover(&[panel], &MAC),
            vec![(3456, 2234), (3840, 2160), (2560, 1440), (1920, 1080)]
        );
        // A 6K display streams at 4K worth of pixels; the probe goes no larger.
        let six_k = crate::source_size(6016, 3384);
        assert_eq!(six_k, (3840, 2160));
        assert_eq!(
            plan_by_cover(&[six_k], &MAC),
            vec![(3840, 2160), (2560, 1440), (1920, 1080)]
        );
        // An ultrawide beside the panel: the longest side of one, the pixels of the other. If the
        // engine refuses that, only sizes smaller on a side are worth trying.
        let wide = crate::source_size(5120, 1440);
        assert_eq!(cover(&[panel, wide]), Some((5120, 1508)));
        assert_eq!(
            plan_by_cover(&[panel, wide], &MAC),
            vec![
                (5120, 1508),
                (4096, 2304),
                (3840, 2160),
                (2560, 1440),
                (1920, 1080)
            ]
        );
        // Portrait displays count by their longer side.
        assert_eq!(cover(&[(1440, 2560)]), Some((2560, 1440)));
        // Nothing read: every size, as before.
        assert_eq!(plan_by_cover(&[], &MAC), MAC.to_vec());
    }

    #[test]
    fn the_cover_takes_every_need() {
        let needs = [(3456, 2234), (5120, 1440), (1440, 2560), (1920, 1080)];
        let c = cover(&needs).unwrap();
        for n in needs {
            assert!(Fit::PixelsAndSide.fits(n, c), "{n:?} in {c:?}");
        }
        // Odd sizes round up to even ones.
        assert_eq!(cover(&[(1001, 999)]), Some((1002, 1000)));
    }

    #[test]
    fn windows_probes_from_the_smallest_preset_that_holds_its_displays() {
        // The owner's 5120 x 1440: 4K has more pixels, as before.
        assert_eq!(
            plan_by_pixels(&[crate::source_size(5120, 1440)], &WINDOWS),
            WINDOWS.to_vec()
        );
        assert_eq!(
            plan_by_pixels(&[(2560, 1440), (1920, 1080)], &WINDOWS),
            vec![(2560, 1440), (1920, 1080), (1280, 720)]
        );
        assert_eq!(
            plan_by_pixels(&[(1920, 1080)], &WINDOWS),
            vec![(1920, 1080), (1280, 720)]
        );
        assert_eq!(
            plan_by_pixels(&[(1366, 768)], &WINDOWS),
            vec![(1920, 1080), (1280, 720)]
        );
        assert_eq!(plan_by_pixels(&[], &WINDOWS), WINDOWS.to_vec());
    }

    #[test]
    fn fitting_by_pixels_and_side() {
        let measured = (3840, 2160);
        assert!(Fit::PixelsAndSide.fits((3456, 2234), measured));
        assert!(!Fit::PixelsAndSide.fits((5120, 1440), measured));
        assert!(Fit::Pixels.fits((5120, 1440), measured));
        assert!(!Fit::Pixels.fits((4096, 2304), measured));
    }

    #[test]
    fn the_file_reads_back_what_was_written() {
        let found = Found {
            key: "Mac16,7 25E246".into(),
            start: (3456, 2234),
            at: 1_796_662_573,
            caps: vec![
                cap(Codec::Hevc, (3456, 2234), 70),
                EncoderCaps {
                    name: String::new(),
                    ..cap(Codec::H264, (3456, 2234), 66)
                },
            ],
        };
        assert_eq!(Found::from_text(&found.to_text()), Some(found.clone()));
        // A line break in a name can't break the file.
        let odd = Found {
            caps: vec![EncoderCaps {
                name: "two\nlines".into(),
                ..cap(Codec::Av1, (1920, 1080), 240)
            }],
            ..found.clone()
        };
        assert_eq!(
            Found::from_text(&odd.to_text()).unwrap().caps[0].name,
            "two lines"
        );
        // Another probe's file, or half of one, isn't read.
        let text = found.to_text();
        assert_eq!(
            Found::from_text(&text.replace("caps 1", "caps 0")),
            None
        );
        assert_eq!(Found::from_text(&text[..text.len() - 20]), None);
        assert_eq!(Found::from_text(""), None);
    }

    #[test]
    fn a_run_probes_once_until_a_larger_display_needs_more() {
        let memo = Memo::new();
        let probes = Cell::new(0);
        let probe = |plan: &[Size]| {
            probes.set(probes.get() + 1);
            vec![cap(Codec::Hevc, plan[0], 60)]
        };
        let small = plan_by_cover(&[(3456, 2234)], &MAC);
        let first = memo.caps_in(None, Some("m"), &small, Fit::PixelsAndSide, probe);
        assert_eq!(first, vec![cap(Codec::Hevc, (3456, 2234), 60)]);
        assert_eq!(memo.caps_in(None, Some("m"), &small, Fit::PixelsAndSide, probe), first);
        // A smaller display (or none of its own) is covered already.
        let smaller = plan_by_cover(&[(2560, 1440)], &MAC);
        assert_eq!(memo.caps_in(None, Some("m"), &smaller, Fit::PixelsAndSide, probe), first);
        assert_eq!(probes.get(), 1);
        // An ultrawide plugged in: its longer side isn't covered, so the engines are measured again.
        let wider = plan_by_cover(&[(3456, 2234), (5120, 1440)], &MAC);
        let again = memo.caps_in(None, Some("m"), &wider, Fit::PixelsAndSide, probe);
        assert_eq!(probes.get(), 2);
        assert_eq!(again, vec![cap(Codec::Hevc, (5120, 1508), 60)]);
        // Another machine's result (a GPU that changed under a running app) isn't used.
        memo.caps_in(None, Some("other"), &small, Fit::PixelsAndSide, probe);
        assert_eq!(probes.get(), 3);
    }

    #[test]
    fn the_next_run_reads_the_file_for_the_same_machine() {
        let file = TempFile::new("next-run");
        let probes = Cell::new(0);
        let probe = |plan: &[Size]| {
            probes.set(probes.get() + 1);
            vec![
                cap(Codec::Hevc, plan[0], 70),
                cap(Codec::H264, plan[0], 66),
            ]
        };
        let plan = plan_by_cover(&[(3456, 2234)], &MAC);
        let measured =
            Memo::new().caps_in(Some(&file.0), Some("m"), &plan, Fit::PixelsAndSide, probe);
        assert_eq!(probes.get(), 1);
        // A later run: no probe.
        let next = Memo::new().caps_in(Some(&file.0), Some("m"), &plan, Fit::PixelsAndSide, probe);
        assert_eq!((next, probes.get()), (measured.clone(), 1));
        // Another macOS build or GPU driver: measured again (and the file now holds that one).
        Memo::new().caps_in(Some(&file.0), Some("m2"), &plan, Fit::PixelsAndSide, probe);
        assert_eq!(probes.get(), 2);
        Memo::new().caps_in(Some(&file.0), Some("m2"), &plan, Fit::PixelsAndSide, probe);
        assert_eq!(probes.get(), 2);
        // A larger display than the file was measured for: measured again.
        let wider = plan_by_cover(&[(5120, 1440)], &MAC);
        Memo::new().caps_in(Some(&file.0), Some("m2"), &wider, Fit::PixelsAndSide, probe);
        assert_eq!(probes.get(), 3);
        // No key for the machine: nothing is read or written.
        Memo::new().caps_in(Some(&file.0), None, &wider, Fit::PixelsAndSide, probe);
        assert_eq!(probes.get(), 4);
    }

    #[test]
    fn an_old_or_empty_result_is_measured_again() {
        let file = TempFile::new("old");
        let probes = Cell::new(0);
        let plan = plan_by_pixels(&[(1920, 1080)], &WINDOWS);
        let found = Found {
            key: "10de 2b85 driver 32.0.15.6614".into(),
            start: plan[0],
            at: now_secs() - MAX_AGE_SECS - 1,
            caps: vec![cap(Codec::Av1, plan[0], 240)],
        };
        write_atomically(&file.0, &found.to_text()).unwrap();
        let probe = |plan: &[Size]| {
            probes.set(probes.get() + 1);
            vec![cap(Codec::Av1, plan[0], 200)]
        };
        let key = Some(found.key.as_str());
        let caps = Memo::new().caps_in(Some(&file.0), key, &plan, Fit::Pixels, probe);
        assert_eq!((caps[0].max_fps, probes.get()), (200, 1));
        // The new result was kept, dated now.
        let kept = Found::from_text(&std::fs::read_to_string(&file.0).unwrap()).unwrap();
        assert!(now_secs().abs_diff(kept.at) < 60);
        assert_eq!(kept.caps[0].max_fps, 200);

        // A probe that found no encoder is kept for the run, never in the file.
        let empty = TempFile::new("empty");
        let none = |_: &[Size]| Vec::new();
        let memo = Memo::new();
        assert!(memo.caps_in(Some(&empty.0), key, &plan, Fit::Pixels, none).is_empty());
        assert!(!empty.0.exists());
        assert!(memo
            .caps_in(Some(&empty.0), key, &plan, Fit::Pixels, |_| panic!("probed twice"))
            .is_empty());
    }
}
