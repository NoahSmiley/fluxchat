//! The crate's clock ([`now_us`]) and the platform clocks events are stamped with, mapped onto
//! it. ScreenCaptureKit stamps frames in host time (`mach_absolute_time` ticks), which counts
//! the same uptime as `now_us` (std's `Instant` reads `CLOCK_UPTIME_RAW` on macOS);
//! Windows.Graphics.Capture and WASAPI in QPC time in 100 ns units, Desktop Duplication in raw
//! QPC ticks. Each converts by the event's distance from "now", read on both clocks back to
//! back.

/// Microseconds on the monotonic clock every timestamp in this crate uses.
pub fn now_us() -> i64 {
    use std::sync::OnceLock;
    use std::time::Instant;
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_micros() as i64
}

/// `now_us` minus how long ago `then_ticks` was, where both tick values are on one clock running
/// at `ticks_per_sec`. Ticks in the future (clock skew between the two reads) map past `now_us`.
pub(crate) fn rebase_us(now_us: i64, now_ticks: i64, then_ticks: i64, ticks_per_sec: i64) -> i64 {
    if ticks_per_sec <= 0 {
        return now_us;
    }
    let age = i128::from(now_ticks - then_ticks) * 1_000_000 / i128::from(ticks_per_sec);
    now_us - age as i64
}

#[cfg(target_os = "macos")]
mod host {
    use std::sync::OnceLock;

    extern "C" {
        fn mach_absolute_time() -> u64;
        /// Fills a `mach_timebase_info_data_t`: numer, denom.
        fn mach_timebase_info(info: *mut [u32; 2]) -> i32;
    }

    /// Host ticks per second: 24 MHz on Apple silicon (a timebase of 125/3 ns), 1 GHz on Intel.
    pub(super) fn rate() -> i64 {
        static RATE: OnceLock<i64> = OnceLock::new();
        *RATE.get_or_init(|| {
            let mut tb = [0u32; 2];
            // SAFETY: fills the two fields.
            unsafe { mach_timebase_info(&mut tb) };
            if tb[0] == 0 || tb[1] == 0 {
                return 1_000_000_000;
            }
            1_000_000_000 * i64::from(tb[1]) / i64::from(tb[0])
        })
    }

    pub(super) fn now_ticks() -> i64 {
        // SAFETY: reads the host clock.
        unsafe { mach_absolute_time() as i64 }
    }

    /// A host-time instant (`mach_absolute_time` ticks: ScreenCaptureKit's stamps) on the
    /// crate's clock.
    pub(crate) fn host_ticks_to_now_us(ticks: u64) -> i64 {
        let now_ticks = now_ticks();
        super::rebase_us(super::now_us(), now_ticks, ticks as i64, rate())
    }
}

#[cfg(target_os = "macos")]
pub(crate) use host::host_ticks_to_now_us;

#[cfg(windows)]
mod qpc {
    use std::sync::OnceLock;

    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

    fn frequency() -> i64 {
        static FREQ: OnceLock<i64> = OnceLock::new();
        *FREQ.get_or_init(|| {
            let mut f = 0i64;
            // SAFETY: writes one i64 through a valid pointer; cannot fail on Windows XP or later.
            unsafe { QueryPerformanceFrequency(&mut f) }.map_or(10_000_000, |_| f)
        })
    }

    fn counter() -> i64 {
        let mut c = 0i64;
        // SAFETY: writes one i64 through a valid pointer; cannot fail on Windows XP or later.
        unsafe { QueryPerformanceCounter(&mut c) }.map_or(0, |_| c)
    }

    /// A raw QPC tick value (Desktop Duplication's `LastPresentTime`) on the crate's clock.
    pub(crate) fn qpc_ticks_to_us(ticks: i64) -> i64 {
        let ticks_now = counter();
        super::rebase_us(super::now_us(), ticks_now, ticks, frequency())
    }

    /// QPC time in 100 ns units (WGC `SystemRelativeTime`, WASAPI's QPC position) on the crate's
    /// clock.
    pub(crate) fn qpc_100ns_to_us(hns: i64) -> i64 {
        let ticks_now = counter();
        let now = super::now_us();
        let hns_now = (i128::from(ticks_now) * 10_000_000 / i128::from(frequency())) as i64;
        super::rebase_us(now, hns_now, hns, 10_000_000)
    }
}

#[cfg(windows)]
pub(crate) use qpc::{qpc_100ns_to_us, qpc_ticks_to_us};

#[cfg(test)]
mod tests {
    use super::rebase_us;

    #[test]
    fn rebases_by_age() {
        // 10 MHz clock: an event 5 ms (50_000 ticks) old.
        assert_eq!(
            rebase_us(1_000_000, 2_000_000, 1_950_000, 10_000_000),
            995_000
        );
        // A 3 MHz QPC (common on older hardware): 3_000 ticks = 1 ms.
        assert_eq!(rebase_us(50_000, 9_000, 6_000, 3_000_000), 49_000);
        // Future ticks land after now; a broken rate leaves now.
        assert_eq!(rebase_us(1_000, 100, 110, 10_000_000), 1_001);
        assert_eq!(rebase_us(1_000, 100, 50, 0), 1_000);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn host_time_maps_onto_the_crate_clock() {
        use super::host::{host_ticks_to_now_us, now_ticks};
        // One instant read on both clocks, converted 10 ms later.
        let (ticks, at) = (now_ticks(), super::now_us());
        std::thread::sleep(std::time::Duration::from_millis(10));
        let error = host_ticks_to_now_us(ticks as u64) - at;
        assert!(error.abs() < 5_000, "{error} us");
    }
}
