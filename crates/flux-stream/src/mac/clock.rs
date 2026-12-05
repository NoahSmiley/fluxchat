//! ScreenCaptureKit stamps frames in host time (`mach_absolute_time` ticks); the crate's
//! timestamps are microseconds on [`crate::now_us`]'s clock. Both count the same uptime
//! (std's `Instant` reads `CLOCK_UPTIME_RAW` on macOS), so a conversion is a timebase scale
//! plus the offset taken at the moment of conversion.

use std::sync::OnceLock;

use super::ffi::mach_absolute_time;

// libc marks the Mach timebase binding deprecated in favour of the mach2 crate; one call
// does not warrant another dependency.
#[allow(deprecated)]
fn timebase() -> (u64, u64) {
    static TB: OnceLock<(u64, u64)> = OnceLock::new();
    *TB.get_or_init(|| {
        let mut tb = libc::mach_timebase_info { numer: 0, denom: 0 };
        // SAFETY: fills the struct.
        unsafe { libc::mach_timebase_info(&mut tb) };
        if tb.denom == 0 {
            (1, 1)
        } else {
            (tb.numer as u64, tb.denom as u64)
        }
    })
}

/// Host ticks to nanoseconds.
pub fn ticks_to_ns(ticks: u64) -> u64 {
    let (n, d) = timebase();
    (ticks as u128 * n as u128 / d as u128) as u64
}

/// A host-time instant (ticks) on the crate's microsecond clock.
pub fn host_ticks_to_now_us(ticks: u64) -> i64 {
    // SAFETY: reads the host clock.
    let now_ticks = unsafe { mach_absolute_time() };
    let now = crate::now_us();
    if ticks >= now_ticks {
        now + (ticks_to_ns(ticks - now_ticks) / 1000) as i64
    } else {
        now - (ticks_to_ns(now_ticks - ticks) / 1000) as i64
    }
}

/// Microseconds since the Unix epoch (the stamp clock shared with a viewer on the same
/// machine).
pub fn wall_us() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    #[test]
    fn host_time_maps_onto_the_crate_clock() {
        let (n, d) = super::timebase();
        // SAFETY: reads the host clock. The host time 10 ms ago:
        let ticks = unsafe { super::mach_absolute_time() } - 10_000_000 * d / n;
        let age = crate::now_us() - super::host_ticks_to_now_us(ticks);
        assert!((10_000..20_000).contains(&age), "{age} us");
    }
}
