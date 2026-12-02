//! System-wide input idle time, which drives automatic "idle" presence.

/// Milliseconds since the last keyboard or mouse input anywhere on the system
/// (always 0 where the platform offers no way to ask).
#[tauri::command]
pub fn get_system_idle_ms() -> u64 {
    platform::idle_ms()
}

#[cfg(windows)]
mod platform {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    pub fn idle_ms() -> u64 {
        let mut last_input = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: `last_input` is a writable LASTINPUTINFO with `cbSize` set, as the API requires.
        if !unsafe { GetLastInputInfo(&mut last_input) }.as_bool() {
            return 0;
        }
        // Both values come from the same wrapping 32-bit millisecond tick counter.
        let now = unsafe { GetTickCount() };
        u64::from(now.wrapping_sub(last_input.dwTime))
    }
}

#[cfg(target_os = "macos")]
mod platform {
    /// `kCGEventSourceStateCombinedSessionState`
    const COMBINED_SESSION_STATE: i32 = 0;
    /// `kCGAnyInputEventType`
    const ANY_INPUT_EVENT: u32 = u32::MAX;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(source_state: i32, event_type: u32) -> f64;
    }

    pub fn idle_ms() -> u64 {
        // SAFETY: a pure query taking two plain integers.
        let seconds = unsafe {
            CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION_STATE, ANY_INPUT_EVENT)
        };
        (seconds.max(0.0) * 1000.0) as u64
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    pub fn idle_ms() -> u64 {
        0
    }
}
