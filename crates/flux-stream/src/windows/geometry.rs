//! Placement for scaling on the GPU, and the capture interval asked of the system.
//! Platform-free so `tests/windows_pure.rs` tests it on any host.

use std::time::Duration;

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

/// The minimum interval to ask Windows.Graphics.Capture for: every refresh (three quarters of
/// one, for jitter). It is always set: since Windows 11 24H2 a session left at its default
/// delivers at most about 60 frames a second, whatever the display's rate.
///
/// The system skips a change that comes even slightly before the interval is up and never sends
/// it later, so asking for the stream's own frame rate lost frames: at whole refreshes less a
/// quarter (15.6 ms for 60 fps on 240 Hz), a game at 144 fps came out at 48, at 100 fps at 50, at
/// 165 at 55, and one at 60 with 1.5 ms of frame-time jitter at 56.6 (simulated). Asked for every
/// change, the capture thread's [`crate::pacer::Pacer`] picks frames on the `fps` schedule, and
/// every one of those gives 60. It costs a colour conversion for each change on screen (up to the
/// display's rate), each well under a millisecond of GPU time.
pub(crate) fn system_interval(refresh_hz: u32) -> Duration {
    let refresh = 1.0 / f64::from(refresh_hz.max(1));
    Duration::from_secs_f64((0.75 * refresh).max(0.001))
}

/// Rounded down to even, at least 2.
fn even_size(v: u32) -> u32 {
    (v & !1).max(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_interval_is_every_refresh() {
        let ms = |hz| (system_interval(hz).as_secs_f64() * 1e4).round() / 10.0;
        assert_eq!(ms(240), 3.1);
        assert_eq!(ms(144), 5.2);
        assert_eq!(ms(60), 12.5);
        assert!(system_interval(0) > Duration::ZERO);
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
