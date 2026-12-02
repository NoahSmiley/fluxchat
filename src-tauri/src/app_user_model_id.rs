//! Windows attributes toast notifications to the process's AppUserModelID and titles them with the
//! display name registered for that ID. Setting both explicitly keeps notifications labelled as
//! Flux instead of inheriting the identity of whatever launched the process.

use windows::core::{w, HSTRING};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_SZ,
};
use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

/// Must run before the notification plugin initializes, because it captures the ID on creation.
pub fn register(app_id: &str, display_name: &str) {
    let key_path = HSTRING::from(format!(r"Software\Classes\AppUserModelId\{app_id}"));
    let display_name: Vec<u8> = display_name
        .encode_utf16()
        .chain([0])
        .flat_map(u16::to_le_bytes)
        .collect();

    // SAFETY: every pointer passed below refers to a live, NUL-terminated wide string or to
    // `key`, which is only used after RegCreateKeyW reports success and is closed exactly once.
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(app_id));

        let mut key = HKEY::default();
        if RegCreateKeyW(HKEY_CURRENT_USER, &key_path, &mut key).is_ok() {
            let _ = RegSetValueExW(key, w!("DisplayName"), 0, REG_SZ, Some(&display_name));
            let _ = RegCloseKey(key);
        }
    }
}
