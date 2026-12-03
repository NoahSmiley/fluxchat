//! Sizes and placement for scaling on the GPU, and the capture interval asked of the system.
//! Platform-free so `tests/windows_pure.rs` tests it on any host.

use std::time::Duration;

/// The stream size for a source of `native` pixels: scaled down (never up) to fit inside `max`,
/// aspect ratio kept, both sides even (NV12 and every hardware encoder need even sizes).
pub(crate) fn output_size(native: (u32, u32), max: Option<(u32, u32)>) -> (u32, u32) {
    let (w, h) = (native.0.max(2), native.1.max(2));
    let (w, h) = match max {
        Some((mw, mh)) if mw > 0 && mh > 0 && (w > mw || h > mh) => {
            // Scale by the tighter of the two limits, in integer arithmetic to stay exact.
            if u64::from(w) * u64::from(mh) >= u64::from(h) * u64::from(mw) {
                (mw, (u64::from(h) * u64::from(mw) / u64::from(w)) as u32)
            } else {
                ((u64::from(w) * u64::from(mh) / u64::from(h)) as u32, mh)
            }
        }
        _ => (w, h),
    };
    (even_size(w), even_size(h))
}

/// Where content of size `src` lands inside a `dst` frame: as large as fits with its aspect
/// ratio kept, centred, edges on even pixels (chroma sites). Returns (left, top, right, bottom).
pub(crate) fn fit(src: (u32, u32), dst: (u32, u32)) -> (u32, u32, u32, u32) {
    let (sw, sh) = (u64::from(src.0.max(1)), u64::from(src.1.max(1)));
    let (dw, dh) = (u64::from(dst.0), u64::from(dst.1));
    let (w, h) = if sw * dh >= sh * dw {
        (dw, sh * dw / sw)
    } else {
        (sw * dh / sh, dh)
    };
    let (w, h) = (
        even_size(w as u32).min(dst.0),
        even_size(h as u32).min(dst.1),
    );
    let left = ((dst.0 - w) / 2) & !1;
    let top = ((dst.1 - h) / 2) & !1;
    (left, top, left + w, top + h)
}

/// The minimum interval to ask Windows.Graphics.Capture for (always set: since Windows 11
/// 24H2 a session left at its default delivers at most about 60 frames a second, whatever the
/// display's rate).
///
/// The system can only hand out whole refreshes, and skips a refresh that comes even slightly
/// before the interval is up, so asking for exactly `1 / fps` gives the next whole number of
/// refreshes: 144 fps on a 240 Hz display came out as 120. Ask instead for the largest whole
/// number of refreshes that fits in one frame at `fps` (less a quarter refresh for jitter); the
/// capture thread's own pacing then picks frames on the `fps` schedule from those.
pub(crate) fn system_interval(fps: u32, refresh_hz: u32) -> Duration {
    let refresh = 1.0 / f64::from(refresh_hz.max(1));
    let frame = 1.0 / f64::from(fps.clamp(1, refresh_hz.max(1)));
    let whole = (frame / refresh + 0.01).floor().max(1.0);
    Duration::from_secs_f64(((whole - 0.25) * refresh).max(0.001))
}

/// Rounded down to even, at least 2.
fn even_size(v: u32) -> u32 {
    (v & !1).max(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_size_fits_and_stays_even() {
        assert_eq!(output_size((3840, 2160), None), (3840, 2160));
        assert_eq!(output_size((3840, 2160), Some((1920, 1080))), (1920, 1080));
        assert_eq!(output_size((2560, 1600), Some((1920, 1080))), (1728, 1080));
        assert_eq!(output_size((1280, 720), Some((1920, 1080))), (1280, 720));
        // A window of odd size.
        assert_eq!(output_size((1001, 777), None), (1000, 776));
        assert_eq!(output_size((5120, 1440), Some((2560, 1440))), (2560, 720));
    }

    #[test]
    fn system_interval_is_whole_refreshes() {
        let ms = |fps, hz| (system_interval(fps, hz).as_secs_f64() * 1e4).round() / 10.0;
        // The full rate, and a rate that is not a divisor of the refresh: every refresh.
        assert_eq!(ms(240, 240), 3.1);
        assert_eq!(ms(144, 240), 3.1);
        assert_eq!(ms(144, 165), 4.5);
        // Divisors: that many refreshes, with jitter room.
        assert_eq!(ms(120, 240), 7.3);
        assert_eq!(ms(60, 240), 15.6);
        assert_eq!(ms(60, 60), 12.5);
        // Never above the display's rate, never zero.
        assert_eq!(ms(500, 240), 3.1);
        assert!(system_interval(1, 0) > Duration::ZERO);
    }

    #[test]
    fn fit_letterboxes_and_pillarboxes() {
        assert_eq!(fit((1920, 1080), (1920, 1080)), (0, 0, 1920, 1080));
        assert_eq!(fit((960, 540), (1920, 1080)), (0, 0, 1920, 1080));
        // Taller content: bars left and right.
        assert_eq!(fit((1000, 1000), (1920, 1080)), (420, 0, 1500, 1080));
        // Wider content: bars top and bottom.
        assert_eq!(fit((3000, 1000), (1920, 1080)), (0, 220, 1920, 860));
    }
}
