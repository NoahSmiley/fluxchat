//! Timestamps from Windows clocks onto the crate's clock ([`crate::now_us`]).
//!
//! Windows.Graphics.Capture stamps frames with `SystemRelativeTime` (QPC time in 100 ns units),
//! Desktop Duplication with raw QPC ticks, and WASAPI with QPC time in 100 ns units. All are the
//! performance counter, so each converts by its distance from "now" on both clocks: read QPC and
//! `now_us()` back to back, then subtract the event's age.

/// `now_us` minus how long ago `then_ticks` was, where both tick values are on one clock running
/// at `ticks_per_sec`. Ticks in the future (clock skew between the two reads) map past `now_us`.
pub(crate) fn rebase_us(now_us: i64, now_ticks: i64, then_ticks: i64, ticks_per_sec: i64) -> i64 {
    if ticks_per_sec <= 0 {
        return now_us;
    }
    let age = i128::from(now_ticks - then_ticks) * 1_000_000 / i128::from(ticks_per_sec);
    now_us - age as i64
}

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
        let now = crate::now_us();
        super::rebase_us(now, ticks_now, ticks, frequency())
    }

    /// QPC time in 100 ns units (WGC `SystemRelativeTime`, WASAPI's QPC position) on the crate's
    /// clock.
    pub(crate) fn qpc_100ns_to_us(hns: i64) -> i64 {
        let ticks_now = counter();
        let now = crate::now_us();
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
}
