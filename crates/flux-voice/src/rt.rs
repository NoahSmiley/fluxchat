//! Scheduling for the capture thread, which must keep up with the
//! microphone: the OS's interactive class where there is a simple way to ask
//! for it. (The device callbacks themselves already run on the OS audio
//! threads.)

pub fn promote_current_thread() {
    #[cfg(target_os = "macos")]
    // SAFETY: plain FFI call that only changes the calling thread's QoS class.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
    }
    #[cfg(windows)]
    // SAFETY: plain FFI calls on the pseudo-handle of the calling thread.
    unsafe {
        use windows_sys::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_TIME_CRITICAL,
        };
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
    }
}
