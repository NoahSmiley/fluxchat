//! Which NVENC preset a session uses. Platform-free, so its tests run on any host.

use crate::{Codec, ContentMode};

/// NVENC's presets run from P1 (fastest) to P7 (best picture per bit).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Preset {
    P2,
    P3,
    P5,
}

/// Pixels a second from which HEVC for motion uses P2 instead of P3 (4 megapixels at 144 fps).
///
/// HEVC on P3 falls behind at about a gigapixel a second: on an RTX 5090, 5120x1440 at 144 fps
/// got 136 fps with 15 frames dropped in 10 s (11.4 ms a frame), so the stream kept stepping down
/// a size and back. P2 held 144 fps with none dropped (6.4 ms). Encoding game footage at that
/// size with the stream's settings, P2 scored within 0.05 VMAF and 0.06 dB PSNR of P3 at 17, 30
/// and 50 Mbps. The margin below a gigapixel is for slower encoders. H.264 and AV1 keep up on P3.
pub(crate) const HEVC_P2_FROM: u64 = 4_000_000 * 144;

/// The preset for a session: P5 for detail (text), P3 for motion, P2 for large, fast HEVC.
pub(crate) fn preset(codec: Codec, mode: ContentMode, width: u32, height: u32, fps: u32) -> Preset {
    match mode {
        ContentMode::Detail => Preset::P5,
        ContentMode::Motion => {
            let rate = u64::from(width) * u64::from(height) * u64::from(fps);
            if codec == Codec::Hevc && rate >= HEVC_P2_FROM {
                Preset::P2
            } else {
                Preset::P3
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_fast_hevc_motion_uses_p2() {
        let motion = |codec, w, h, fps| preset(codec, ContentMode::Motion, w, h, fps);
        assert_eq!(motion(Codec::Hevc, 5120, 1440, 144), Preset::P2);
        assert_eq!(motion(Codec::Hevc, 5120, 1440, 120), Preset::P2);
        assert_eq!(motion(Codec::Hevc, 3840, 2160, 144), Preset::P2);
        assert_eq!(motion(Codec::Hevc, 3840, 1080, 144), Preset::P2);
        assert_eq!(motion(Codec::Hevc, 2560, 1440, 144), Preset::P3);
        assert_eq!(motion(Codec::Hevc, 3840, 2160, 60), Preset::P3);
        assert_eq!(motion(Codec::Av1, 5120, 1440, 144), Preset::P3);
        assert_eq!(motion(Codec::H264, 3840, 2160, 144), Preset::P3);
    }

    #[test]
    fn detail_always_uses_p5() {
        assert_eq!(
            preset(Codec::Hevc, ContentMode::Detail, 5120, 1440, 144),
            Preset::P5
        );
        assert_eq!(
            preset(Codec::H264, ContentMode::Detail, 1920, 1080, 30),
            Preset::P5
        );
    }
}
