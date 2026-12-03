//! Real-time scheduling for the audio workers: the capture thread (the
//! engine) and the playout thread (mixing). The device callbacks already
//! run on the OS audio threads; the workers get the same class so another
//! busy app cannot delay them:
//!
//! * macOS: the Mach time-constraint policy (what Core Audio's own I/O
//!   threads use), with the worker's period and CPU budget;
//! * Linux: `SCHED_FIFO` at the highest priority but one, when the process
//!   may (rtkit or `RLIMIT_RTPRIO`); otherwise the thread stays as it is;
//! * Windows: MMCSS "Pro Audio" (the multimedia class scheduler's audio
//!   task), falling back to time-critical priority.

use std::time::Duration;

/// A worker's timing: it wakes every `period` and needs `computation` of
/// CPU, finished within `constraint` of waking. Only macOS's time-constraint
/// policy takes the timing; elsewhere the class alone is set.
#[derive(Clone, Copy, Debug)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct RtParams {
    pub period: Duration,
    pub computation: Duration,
    pub constraint: Duration,
}

/// Promotes the calling thread; returns what it got, for the log.
pub fn promote_current_thread(p: RtParams) -> &'static str {
    imp::promote(p)
}

#[cfg(target_os = "macos")]
mod imp {
    use super::RtParams;

    // libc marks its Mach timebase binding deprecated in favour of the
    // mach2 crate; one call does not warrant another dependency.
    #[allow(deprecated)]
    pub fn promote(p: RtParams) -> &'static str {
        // SAFETY: plain Mach/pthread calls on the calling thread with
        // initialized arguments.
        unsafe {
            let mut tb = libc::mach_timebase_info { numer: 0, denom: 0 };
            if libc::mach_timebase_info(&mut tb) == 0 && tb.numer > 0 {
                let abs = |d: std::time::Duration| {
                    (d.as_nanos() as u64 * tb.denom as u64 / tb.numer as u64).min(u32::MAX as u64)
                        as u32
                };
                let mut policy = libc::thread_time_constraint_policy {
                    period: abs(p.period),
                    computation: abs(p.computation),
                    constraint: abs(p.constraint.max(p.computation)),
                    preemptible: 1,
                };
                let thread = libc::pthread_mach_thread_np(libc::pthread_self());
                let kr = libc::thread_policy_set(
                    thread,
                    libc::THREAD_TIME_CONSTRAINT_POLICY as libc::thread_policy_flavor_t,
                    &mut policy as *mut libc::thread_time_constraint_policy
                        as libc::thread_policy_t,
                    libc::THREAD_TIME_CONSTRAINT_POLICY_COUNT,
                );
                if kr == 0 {
                    return "time-constraint";
                }
            }
            libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
            "user-interactive QoS"
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod imp {
    use super::RtParams;

    pub fn promote(_: RtParams) -> &'static str {
        // SAFETY: plain pthread calls on the calling thread.
        unsafe {
            let max = libc::sched_get_priority_max(libc::SCHED_FIFO);
            let param = libc::sched_param {
                sched_priority: (max - 1).max(1),
            };
            if libc::pthread_setschedparam(libc::pthread_self(), libc::SCHED_FIFO, &param) == 0 {
                "SCHED_FIFO"
            } else {
                "normal (no real-time permission)"
            }
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::RtParams;
    use windows_sys::Win32::System::Threading::{
        AvSetMmThreadCharacteristicsW, AvSetMmThreadPriority, GetCurrentThread, SetThreadPriority,
        AVRT_PRIORITY_HIGH, THREAD_PRIORITY_TIME_CRITICAL,
    };

    pub fn promote(_: RtParams) -> &'static str {
        let task: Vec<u16> = "Pro Audio\0".encode_utf16().collect();
        let mut index = 0u32;
        // SAFETY: plain FFI calls on the calling thread; `task` is a
        // NUL-terminated UTF-16 string that outlives the call. The MMCSS
        // handle stays registered for the thread's lifetime.
        unsafe {
            let handle = AvSetMmThreadCharacteristicsW(task.as_ptr(), &mut index);
            if !handle.is_null() {
                AvSetMmThreadPriority(handle, AVRT_PRIORITY_HIGH);
                return "MMCSS Pro Audio";
            }
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
        }
        "time-critical priority"
    }
}

#[cfg(not(any(unix, windows)))]
mod imp {
    pub fn promote(_: super::RtParams) -> &'static str {
        "normal"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn promotes_a_worker_thread() {
        let got = std::thread::spawn(|| {
            promote_current_thread(RtParams {
                period: Duration::from_millis(10),
                computation: Duration::from_millis(2),
                constraint: Duration::from_millis(10),
            })
        })
        .join()
        .unwrap();
        #[cfg(target_os = "macos")]
        assert_eq!(got, "time-constraint");
        let _ = got;
    }
}
